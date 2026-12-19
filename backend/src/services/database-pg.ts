import { Pool, PoolClient, PoolConfig, types } from "pg";
import type {
  IDatabaseService,
  CachedOrganization,
  CachedTicket,
  CachedCSMAssignment,
  CachedPMAssignment,
  CachedAccountHierarchy,
  SyncStatus,
  CachedGitHubLink,
  Conversation,
  ConversationMessage,
  TicketStats,
  PriorityBreakdown,
  CSMPortfolio,
  PMPortfolio,
  UserPreferences,
  CachedOrgContact,
  CachedProductUserActivity,
  DeploymentTemplate,
  DeploymentTemplateItem,
  DeploymentAuditEntry,
  DeploymentType,
  DeploymentPlan,
  DeploymentPlanItem,
  PlanStatus,
} from "./database-interface.js";

// PostgreSQL connection configuration
interface PgConfig {
  host: string;
  port?: number;
  database: string;
  user: string;
  password: string;
}

function loadPgConfig(): PgConfig {
  const instanceConnectionName = process.env.INSTANCE_CONNECTION_NAME;

  if (instanceConnectionName) {
    // Cloud Run with Cloud SQL - use Unix socket
    return {
      host: `/cloudsql/${instanceConnectionName}`,
      database: process.env.PG_DATABASE || "csm_dashboard",
      user: process.env.PG_USER || "csm_app",
      password: process.env.PG_PASSWORD || "",
    };
  }

  // Local development with TCP
  return {
    host: process.env.PG_HOST || "localhost",
    port: parseInt(process.env.PG_PORT || "5432", 10),
    database: process.env.PG_DATABASE || "csm_dashboard",
    user: process.env.PG_USER || "postgres",
    password: process.env.PG_PASSWORD || "postgres",
  };
}

// Parse BIGINT (OID 20) as JavaScript numbers instead of strings.
// Safe because Zendesk IDs (max ~40 trillion) are well within Number.MAX_SAFE_INTEGER (~9 quadrillion).
types.setTypeParser(20, (val: string) => parseInt(val, 10));

export class DatabaseServicePg implements IDatabaseService {
  private pool: Pool;

  constructor(config?: PgConfig) {
    const pgConfig = config || loadPgConfig();

    const poolConfig: PoolConfig = {
      host: pgConfig.host,
      port: pgConfig.port,
      database: pgConfig.database,
      user: pgConfig.user,
      password: pgConfig.password,
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
    };

    this.pool = new Pool(poolConfig);

    // Handle pool errors
    this.pool.on("error", (err) => {
      console.error("Unexpected PostgreSQL pool error:", err);
    });
  }

  async initialize(): Promise<void> {
    await this.createTables();
    await this.migrateSchema();
    console.log("PostgreSQL database initialized");
  }

  private async createTables(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS organizations (
        id BIGINT PRIMARY KEY,
        name TEXT NOT NULL,
        domain_names TEXT,
        salesforce_id TEXT,
        salesforce_account_name TEXT,
        created_at TEXT,
        updated_at TEXT,
        cached_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS tickets (
        id BIGINT PRIMARY KEY,
        organization_id BIGINT REFERENCES organizations(id),
        subject TEXT,
        status TEXT NOT NULL,
        priority TEXT,
        requester_id BIGINT,
        assignee_id BIGINT,
        tags TEXT,
        created_at TEXT,
        updated_at TEXT,
        cached_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        product TEXT,
        module TEXT,
        ticket_type TEXT,
        workflow_status TEXT,
        issue_subtype TEXT,
        is_escalated INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS csm_assignments (
        account_id TEXT PRIMARY KEY,
        account_name TEXT NOT NULL,
        csm_id TEXT NOT NULL,
        csm_name TEXT NOT NULL,
        csm_email TEXT NOT NULL,
        zendesk_org_id BIGINT,
        cached_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS pm_assignments (
        account_id TEXT PRIMARY KEY,
        account_name TEXT NOT NULL,
        pm_id TEXT NOT NULL,
        pm_name TEXT NOT NULL,
        pm_email TEXT NOT NULL,
        zendesk_org_id BIGINT,
        cached_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS account_hierarchy (
        account_id TEXT PRIMARY KEY,
        account_name TEXT NOT NULL,
        parent_id TEXT,
        parent_name TEXT,
        ultimate_parent_id TEXT NOT NULL,
        ultimate_parent_name TEXT NOT NULL,
        cached_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS sync_status (
        type TEXT PRIMARY KEY,
        last_sync TEXT NOT NULL,
        status TEXT NOT NULL,
        record_count INTEGER DEFAULT 0,
        error_message TEXT
      );

      CREATE TABLE IF NOT EXISTS github_issue_links (
        id SERIAL PRIMARY KEY,
        zendesk_ticket_id BIGINT NOT NULL,
        github_issue_number INTEGER NOT NULL,
        github_repo TEXT NOT NULL,
        github_project_title TEXT,
        project_status TEXT,
        sprint TEXT,
        milestone TEXT,
        release_version TEXT,
        github_url TEXT,
        github_updated_at TEXT,
        cached_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(zendesk_ticket_id, github_issue_number, github_repo)
      );

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        user_email TEXT NOT NULL,
        channel TEXT NOT NULL CHECK (channel IN ('web', 'slack', 'email')),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        metadata TEXT
      );

      CREATE TABLE IF NOT EXISTS conversation_messages (
        id SERIAL PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool_use', 'tool_result')),
        content TEXT NOT NULL,
        tool_name TEXT,
        tool_input TEXT,
        tool_result TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS sync_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS user_preferences (
        email TEXT PRIMARY KEY,
        role TEXT,
        calendly_url TEXT,
        calendly_token TEXT,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS org_contacts (
        keycloak_id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL,
        email TEXT,
        name TEXT,
        title TEXT,
        account_id TEXT,
        account_name TEXT,
        cached_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS product_user_activity (
        product_slug TEXT NOT NULL,
        org_key TEXT NOT NULL,
        keycloak_id TEXT NOT NULL,
        last_seen DATE,
        event_count_90d INTEGER DEFAULT 0,
        cached_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (product_slug, org_key, keycloak_id)
      );

      -- Deployment templates (Phase 2)
      CREATE TABLE IF NOT EXISTS deployment_templates (
        id BIGSERIAL PRIMARY KEY,
        product TEXT NOT NULL,
        deployment_type TEXT NOT NULL,
        name TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        description TEXT,
        source_file TEXT,
        created_by TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(product, deployment_type, version)
      );

      CREATE TABLE IF NOT EXISTS deployment_template_items (
        id BIGSERIAL PRIMARY KEY,
        template_id BIGINT NOT NULL REFERENCES deployment_templates(id) ON DELETE CASCADE,
        parent_id BIGINT REFERENCES deployment_template_items(id) ON DELETE CASCADE,
        item_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        activity_type TEXT NOT NULL,
        description TEXT NOT NULL,
        target_outcome TEXT,
        default_deque_role TEXT,
        default_estimated_days INTEGER,
        notes TEXT
      );

      CREATE TABLE IF NOT EXISTS deployment_plans (
        id BIGSERIAL PRIMARY KEY,
        template_id BIGINT NOT NULL REFERENCES deployment_templates(id),
        opportunity_id TEXT NOT NULL,
        opportunity_name TEXT,
        product TEXT NOT NULL,
        account_id TEXT NOT NULL,
        account_name TEXT,
        tsa_email TEXT,
        ie_email TEXT,
        status TEXT NOT NULL DEFAULT 'not_started',
        created_by TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(opportunity_id, product)
      );

      CREATE TABLE IF NOT EXISTS deployment_plan_items (
        id BIGSERIAL PRIMARY KEY,
        plan_id BIGINT NOT NULL REFERENCES deployment_plans(id) ON DELETE CASCADE,
        template_item_id BIGINT REFERENCES deployment_template_items(id) ON DELETE SET NULL,
        parent_id BIGINT REFERENCES deployment_plan_items(id) ON DELETE CASCADE,
        item_id TEXT,
        position INTEGER NOT NULL,
        activity_type TEXT NOT NULL,
        description TEXT NOT NULL,
        target_outcome TEXT,
        progress_status TEXT NOT NULL DEFAULT 'not_started',
        notes TEXT,
        deque_responsible TEXT,
        customer_responsible TEXT,
        start_date DATE,
        end_date DATE,
        estimated_days INTEGER,
        actual_days INTEGER,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS deployment_audit (
        id BIGSERIAL PRIMARY KEY,
        plan_id BIGINT REFERENCES deployment_plans(id) ON DELETE CASCADE,
        plan_item_id BIGINT REFERENCES deployment_plan_items(id) ON DELETE SET NULL,
        template_id BIGINT REFERENCES deployment_templates(id) ON DELETE SET NULL,
        template_item_id BIGINT REFERENCES deployment_template_items(id) ON DELETE SET NULL,
        actor_email TEXT NOT NULL,
        action TEXT NOT NULL,
        details_json JSONB,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Create indexes
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_tickets_org ON tickets(organization_id);
      CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);
      CREATE INDEX IF NOT EXISTS idx_tickets_updated ON tickets(updated_at);
      CREATE INDEX IF NOT EXISTS idx_csm_email ON csm_assignments(csm_email);
      CREATE INDEX IF NOT EXISTS idx_csm_name ON csm_assignments(csm_name);
      CREATE INDEX IF NOT EXISTS idx_csm_org ON csm_assignments(zendesk_org_id);
      CREATE INDEX IF NOT EXISTS idx_github_links_ticket ON github_issue_links(zendesk_ticket_id);
      CREATE INDEX IF NOT EXISTS idx_github_links_repo ON github_issue_links(github_repo);
      CREATE INDEX IF NOT EXISTS idx_messages_conversation ON conversation_messages(conversation_id);
      CREATE INDEX IF NOT EXISTS idx_messages_created ON conversation_messages(created_at);
      CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_email);
      CREATE INDEX IF NOT EXISTS idx_hierarchy_parent ON account_hierarchy(ultimate_parent_id);
      CREATE INDEX IF NOT EXISTS idx_hierarchy_parent_name ON account_hierarchy(ultimate_parent_name);
      CREATE INDEX IF NOT EXISTS idx_org_contacts_account ON org_contacts(account_id);
      CREATE INDEX IF NOT EXISTS idx_org_contacts_email ON org_contacts(email);
      CREATE INDEX IF NOT EXISTS idx_pua_product_org ON product_user_activity(product_slug, org_key);
      CREATE INDEX IF NOT EXISTS idx_pua_keycloak ON product_user_activity(keycloak_id);
      CREATE INDEX IF NOT EXISTS idx_dti_template ON deployment_template_items(template_id);
      CREATE INDEX IF NOT EXISTS idx_dti_parent ON deployment_template_items(parent_id);
      CREATE INDEX IF NOT EXISTS idx_dp_tsa ON deployment_plans(tsa_email);
      CREATE INDEX IF NOT EXISTS idx_dp_account ON deployment_plans(account_id);
      CREATE INDEX IF NOT EXISTS idx_dpi_plan ON deployment_plan_items(plan_id);
      CREATE INDEX IF NOT EXISTS idx_dpi_parent ON deployment_plan_items(parent_id);
      CREATE INDEX IF NOT EXISTS idx_dpi_status ON deployment_plan_items(progress_status);
      CREATE INDEX IF NOT EXISTS idx_da_plan ON deployment_audit(plan_id);
      CREATE INDEX IF NOT EXISTS idx_da_actor ON deployment_audit(actor_email);
      CREATE INDEX IF NOT EXISTS idx_da_created ON deployment_audit(created_at);
    `);
  }

  private async migrateSchema(): Promise<void> {
    // Check and add missing columns for tickets table
    const ticketColumns = await this.pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'tickets'
    `);
    const ticketColumnNames = ticketColumns.rows.map((c) => c.column_name);

    if (!ticketColumnNames.includes("product")) {
      await this.pool.query("ALTER TABLE tickets ADD COLUMN product TEXT");
    }
    if (!ticketColumnNames.includes("module")) {
      await this.pool.query("ALTER TABLE tickets ADD COLUMN module TEXT");
    }
    if (!ticketColumnNames.includes("ticket_type")) {
      await this.pool.query("ALTER TABLE tickets ADD COLUMN ticket_type TEXT");
    }
    if (!ticketColumnNames.includes("workflow_status")) {
      await this.pool.query("ALTER TABLE tickets ADD COLUMN workflow_status TEXT");
    }
    if (!ticketColumnNames.includes("issue_subtype")) {
      await this.pool.query("ALTER TABLE tickets ADD COLUMN issue_subtype TEXT");
    }
    if (!ticketColumnNames.includes("is_escalated")) {
      await this.pool.query("ALTER TABLE tickets ADD COLUMN is_escalated INTEGER DEFAULT 0");
    }

    // Check and add missing columns for organizations table
    const orgColumns = await this.pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'organizations'
    `);
    const orgColumnNames = orgColumns.rows.map((c) => c.column_name);

    if (!orgColumnNames.includes("salesforce_id")) {
      await this.pool.query("ALTER TABLE organizations ADD COLUMN salesforce_id TEXT");
    }
    if (!orgColumnNames.includes("salesforce_account_name")) {
      await this.pool.query("ALTER TABLE organizations ADD COLUMN salesforce_account_name TEXT");
    }
    if (!orgColumnNames.includes("sf_ultimate_parent_name")) {
      await this.pool.query("ALTER TABLE organizations ADD COLUMN sf_ultimate_parent_name TEXT");
    }
  }

  // ==================
  // Organizations
  // ==================

  async upsertOrganization(org: CachedOrganization): Promise<void> {
    await this.pool.query(
      `INSERT INTO organizations (id, name, domain_names, salesforce_id, salesforce_account_name, created_at, updated_at, cached_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         domain_names = EXCLUDED.domain_names,
         salesforce_id = EXCLUDED.salesforce_id,
         salesforce_account_name = EXCLUDED.salesforce_account_name,
         created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at,
         cached_at = CURRENT_TIMESTAMP`,
      [org.id, org.name, org.domain_names, org.salesforce_id, org.salesforce_account_name, org.created_at, org.updated_at]
    );
  }

  async upsertOrganizations(orgs: CachedOrganization[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const org of orgs) {
        await client.query(
          `INSERT INTO organizations (id, name, domain_names, salesforce_id, salesforce_account_name, created_at, updated_at, cached_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
           ON CONFLICT (id) DO UPDATE SET
             name = EXCLUDED.name,
             domain_names = EXCLUDED.domain_names,
             salesforce_id = EXCLUDED.salesforce_id,
             salesforce_account_name = EXCLUDED.salesforce_account_name,
             created_at = EXCLUDED.created_at,
             updated_at = EXCLUDED.updated_at,
             cached_at = CURRENT_TIMESTAMP`,
          [org.id, org.name, org.domain_names, org.salesforce_id, org.salesforce_account_name, org.created_at, org.updated_at]
        );
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async getOrganizationBySalesforceId(salesforceId: string): Promise<CachedOrganization | undefined> {
    const result = await this.pool.query("SELECT * FROM organizations WHERE salesforce_id = $1", [salesforceId]);
    return result.rows[0] as CachedOrganization | undefined;
  }

  async updateOrganizationSfAccountName(zendeskOrgId: number, sfAccountName: string): Promise<void> {
    await this.pool.query("UPDATE organizations SET salesforce_account_name = $1 WHERE id = $2", [sfAccountName, zendeskOrgId]);
  }

  async getOrganizations(): Promise<CachedOrganization[]> {
    const result = await this.pool.query("SELECT * FROM organizations ORDER BY name");
    return result.rows as CachedOrganization[];
  }

  async getDomainToAccountMap(): Promise<Map<string, string>> {
    const orgs = await this.getOrganizations();
    const domainMap = new Map<string, string>();

    for (const org of orgs) {
      const accountName = org.salesforce_account_name || org.name;
      const domains = JSON.parse(org.domain_names || "[]") as string[];

      for (const domain of domains) {
        domainMap.set(domain.toLowerCase(), accountName);
      }
    }

    return domainMap;
  }

  async getOrganization(id: number): Promise<CachedOrganization | undefined> {
    const result = await this.pool.query("SELECT * FROM organizations WHERE id = $1", [id]);
    return result.rows[0] as CachedOrganization | undefined;
  }

  // ==================
  // Tickets
  // ==================

  async upsertTicket(ticket: CachedTicket): Promise<void> {
    await this.pool.query(
      `INSERT INTO tickets (id, organization_id, subject, status, priority, requester_id, assignee_id, tags, created_at, updated_at, cached_at, product, module, ticket_type, workflow_status, issue_subtype, is_escalated)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CURRENT_TIMESTAMP, $11, $12, $13, $14, $15, $16)
       ON CONFLICT (id) DO UPDATE SET
         organization_id = EXCLUDED.organization_id,
         subject = EXCLUDED.subject,
         status = EXCLUDED.status,
         priority = EXCLUDED.priority,
         requester_id = EXCLUDED.requester_id,
         assignee_id = EXCLUDED.assignee_id,
         tags = EXCLUDED.tags,
         created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at,
         cached_at = CURRENT_TIMESTAMP,
         product = EXCLUDED.product,
         module = EXCLUDED.module,
         ticket_type = EXCLUDED.ticket_type,
         workflow_status = EXCLUDED.workflow_status,
         issue_subtype = EXCLUDED.issue_subtype,
         is_escalated = EXCLUDED.is_escalated`,
      [
        ticket.id,
        ticket.organization_id,
        ticket.subject,
        ticket.status,
        ticket.priority,
        ticket.requester_id,
        ticket.assignee_id,
        ticket.tags,
        ticket.created_at,
        ticket.updated_at,
        ticket.product,
        ticket.module,
        ticket.ticket_type,
        ticket.workflow_status,
        ticket.issue_subtype,
        ticket.is_escalated,
      ]
    );
  }

  async upsertTickets(tickets: CachedTicket[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const ticket of tickets) {
        await client.query(
          `INSERT INTO tickets (id, organization_id, subject, status, priority, requester_id, assignee_id, tags, created_at, updated_at, cached_at, product, module, ticket_type, workflow_status, issue_subtype, is_escalated)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CURRENT_TIMESTAMP, $11, $12, $13, $14, $15, $16)
           ON CONFLICT (id) DO UPDATE SET
             organization_id = EXCLUDED.organization_id,
             subject = EXCLUDED.subject,
             status = EXCLUDED.status,
             priority = EXCLUDED.priority,
             requester_id = EXCLUDED.requester_id,
             assignee_id = EXCLUDED.assignee_id,
             tags = EXCLUDED.tags,
             created_at = EXCLUDED.created_at,
             updated_at = EXCLUDED.updated_at,
             cached_at = CURRENT_TIMESTAMP,
             product = EXCLUDED.product,
             module = EXCLUDED.module,
             ticket_type = EXCLUDED.ticket_type,
             workflow_status = EXCLUDED.workflow_status,
             issue_subtype = EXCLUDED.issue_subtype,
             is_escalated = EXCLUDED.is_escalated`,
          [
            ticket.id,
            ticket.organization_id,
            ticket.subject,
            ticket.status,
            ticket.priority,
            ticket.requester_id,
            ticket.assignee_id,
            ticket.tags,
            ticket.created_at,
            ticket.updated_at,
            ticket.product,
            ticket.module,
            ticket.ticket_type,
            ticket.workflow_status,
            ticket.issue_subtype,
            ticket.is_escalated,
          ]
        );
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async getEscalationCount(orgId: number): Promise<number> {
    const result = await this.pool.query(
      `SELECT COUNT(*) as count FROM tickets
       WHERE organization_id = $1 AND is_escalated = 1 AND status NOT IN ('solved', 'closed')`,
      [orgId]
    );
    return parseInt(result.rows[0].count, 10) || 0;
  }

  async getTicketsByOrganization(orgId: number): Promise<CachedTicket[]> {
    const result = await this.pool.query(
      "SELECT * FROM tickets WHERE organization_id = $1 ORDER BY updated_at DESC",
      [orgId]
    );
    return result.rows as CachedTicket[];
  }

  async getTicketsByStatus(orgId: number, status: string): Promise<CachedTicket[]> {
    const result = await this.pool.query(
      "SELECT * FROM tickets WHERE organization_id = $1 AND status = $2 ORDER BY updated_at DESC",
      [orgId, status]
    );
    return result.rows as CachedTicket[];
  }

  async getTicketsByPriority(orgId: number, priority: string): Promise<CachedTicket[]> {
    const result = await this.pool.query(
      "SELECT * FROM tickets WHERE organization_id = $1 AND priority = $2 AND status NOT IN ('solved', 'closed') ORDER BY updated_at DESC",
      [orgId, priority]
    );
    return result.rows as CachedTicket[];
  }

  async getTicketsByProduct(orgId: number, product: string): Promise<CachedTicket[]> {
    const result = await this.pool.query(
      "SELECT * FROM tickets WHERE organization_id = $1 AND product = $2 ORDER BY updated_at DESC",
      [orgId, product]
    );
    return result.rows as CachedTicket[];
  }

  async getTicketsByModule(orgId: number, product: string, module: string): Promise<CachedTicket[]> {
    const result = await this.pool.query(
      "SELECT * FROM tickets WHERE organization_id = $1 AND product = $2 AND module = $3 ORDER BY updated_at DESC",
      [orgId, product, module]
    );
    return result.rows as CachedTicket[];
  }

  async getTicketsByType(orgId: number, ticketType: string): Promise<CachedTicket[]> {
    const result = await this.pool.query(
      "SELECT * FROM tickets WHERE organization_id = $1 AND ticket_type = $2 ORDER BY updated_at DESC",
      [orgId, ticketType]
    );
    return result.rows as CachedTicket[];
  }

  async getTicketsByIds(ids: number[]): Promise<CachedTicket[]> {
    if (ids.length === 0) return [];
    const result = await this.pool.query(
      "SELECT * FROM tickets WHERE id = ANY($1)",
      [ids]
    );
    return result.rows as CachedTicket[];
  }

  async getAllTickets(): Promise<CachedTicket[]> {
    const result = await this.pool.query("SELECT * FROM tickets ORDER BY updated_at DESC");
    return result.rows as CachedTicket[];
  }

  async getTicketStats(orgId: number): Promise<TicketStats> {
    const result = await this.pool.query(
      `SELECT
        COUNT(*) as total,
        SUM(CASE WHEN status = 'new' THEN 1 ELSE 0 END) as new,
        SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) as open,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending,
        SUM(CASE WHEN status = 'hold' THEN 1 ELSE 0 END) as hold,
        SUM(CASE WHEN status = 'solved' THEN 1 ELSE 0 END) as solved,
        SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END) as closed
      FROM tickets WHERE organization_id = $1`,
      [orgId]
    );

    const row = result.rows[0];
    return {
      total: parseInt(row.total, 10) || 0,
      new: parseInt(row.new, 10) || 0,
      open: parseInt(row.open, 10) || 0,
      pending: parseInt(row.pending, 10) || 0,
      hold: parseInt(row.hold, 10) || 0,
      solved: parseInt(row.solved, 10) || 0,
      closed: parseInt(row.closed, 10) || 0,
    };
  }

  async getPriorityBreakdown(orgId: number): Promise<PriorityBreakdown> {
    const result = await this.pool.query(
      `SELECT
        SUM(CASE WHEN priority = 'low' THEN 1 ELSE 0 END) as low,
        SUM(CASE WHEN priority = 'normal' OR priority IS NULL THEN 1 ELSE 0 END) as normal,
        SUM(CASE WHEN priority = 'high' THEN 1 ELSE 0 END) as high,
        SUM(CASE WHEN priority = 'urgent' THEN 1 ELSE 0 END) as urgent
      FROM tickets WHERE organization_id = $1 AND status NOT IN ('solved', 'closed')`,
      [orgId]
    );

    const row = result.rows[0];
    return {
      low: parseInt(row.low, 10) || 0,
      normal: parseInt(row.normal, 10) || 0,
      high: parseInt(row.high, 10) || 0,
      urgent: parseInt(row.urgent, 10) || 0,
    };
  }

  // ==================
  // CSM Assignments
  // ==================

  async upsertCSMAssignment(assignment: CachedCSMAssignment): Promise<void> {
    await this.pool.query(
      `INSERT INTO csm_assignments (account_id, account_name, csm_id, csm_name, csm_email, zendesk_org_id, cached_at)
       VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
       ON CONFLICT (account_id) DO UPDATE SET
         account_name = EXCLUDED.account_name,
         csm_id = EXCLUDED.csm_id,
         csm_name = EXCLUDED.csm_name,
         csm_email = EXCLUDED.csm_email,
         zendesk_org_id = EXCLUDED.zendesk_org_id,
         cached_at = CURRENT_TIMESTAMP`,
      [assignment.account_id, assignment.account_name, assignment.csm_id, assignment.csm_name, assignment.csm_email, assignment.zendesk_org_id]
    );
  }

  async upsertCSMAssignments(assignments: CachedCSMAssignment[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Clear existing assignments first
      await client.query("DELETE FROM csm_assignments");

      for (const a of assignments) {
        await client.query(
          `INSERT INTO csm_assignments (account_id, account_name, csm_id, csm_name, csm_email, zendesk_org_id, cached_at)
           VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)`,
          [a.account_id, a.account_name, a.csm_id, a.csm_name, a.csm_email, a.zendesk_org_id]
        );
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async getCSMAssignments(): Promise<CachedCSMAssignment[]> {
    const result = await this.pool.query("SELECT * FROM csm_assignments ORDER BY csm_name, account_name");
    return result.rows as CachedCSMAssignment[];
  }

  async getCSMPortfolios(): Promise<CSMPortfolio[]> {
    // Use STRING_AGG instead of GROUP_CONCAT
    const result = await this.pool.query(`
      SELECT
        csm_name,
        STRING_AGG(DISTINCT zendesk_org_id::text, ',') as org_ids,
        STRING_AGG(DISTINCT csm_email, ',') as emails
      FROM csm_assignments
      WHERE zendesk_org_id IS NOT NULL
      GROUP BY csm_name
      ORDER BY csm_name
    `);

    return result.rows.map((row) => {
      const emails = row.emails ? row.emails.split(",") : [];
      const dequeEmail = emails.find((e: string) => e.toLowerCase().endsWith("@deque.com"));
      const csm_email = dequeEmail || emails[0] || "";

      return {
        csm_email,
        csm_name: row.csm_name,
        org_ids: row.org_ids ? row.org_ids.split(",").map(Number) : [],
      };
    });
  }

  async getCSMPortfolioByEmail(email: string): Promise<CSMPortfolio | null> {
    // First, find the CSM name for this email
    const csmNameResult = await this.pool.query(
      "SELECT csm_name FROM csm_assignments WHERE LOWER(csm_email) = LOWER($1) LIMIT 1",
      [email]
    );

    if (csmNameResult.rows.length === 0) return null;

    const csmName = csmNameResult.rows[0].csm_name;

    // Then get all accounts for this CSM
    const result = await this.pool.query(
      `SELECT
        csm_name,
        STRING_AGG(DISTINCT zendesk_org_id::text, ',') as org_ids,
        STRING_AGG(DISTINCT csm_email, ',') as emails
      FROM csm_assignments
      WHERE zendesk_org_id IS NOT NULL AND csm_name = $1
      GROUP BY csm_name`,
      [csmName]
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    const emails = row.emails ? row.emails.split(",") : [];
    const dequeEmail = emails.find((e: string) => e.toLowerCase().endsWith("@deque.com"));
    const csm_email = dequeEmail || emails[0] || email;

    return {
      csm_email,
      csm_name: row.csm_name,
      org_ids: row.org_ids ? row.org_ids.split(",").map(Number) : [],
    };
  }

  async getCSMAssignmentByOrgId(orgId: number): Promise<CachedCSMAssignment | null> {
    const result = await this.pool.query("SELECT * FROM csm_assignments WHERE zendesk_org_id = $1", [orgId]);
    return result.rows[0] as CachedCSMAssignment | null;
  }

  // ==================
  // PM Assignments
  // ==================

  async upsertPMAssignments(assignments: CachedPMAssignment[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Clear existing assignments first
      await client.query("DELETE FROM pm_assignments");

      for (const a of assignments) {
        await client.query(
          `INSERT INTO pm_assignments (account_id, account_name, pm_id, pm_name, pm_email, zendesk_org_id, cached_at)
           VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)`,
          [a.account_id, a.account_name, a.pm_id, a.pm_name, a.pm_email, a.zendesk_org_id]
        );
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async getPMAssignments(): Promise<CachedPMAssignment[]> {
    const result = await this.pool.query("SELECT * FROM pm_assignments ORDER BY pm_name, account_name");
    return result.rows as CachedPMAssignment[];
  }

  async getPMPortfolios(): Promise<PMPortfolio[]> {
    const result = await this.pool.query(`
      SELECT
        pm_name,
        STRING_AGG(DISTINCT zendesk_org_id::text, ',') as org_ids,
        STRING_AGG(DISTINCT pm_email, ',') as emails
      FROM pm_assignments
      WHERE zendesk_org_id IS NOT NULL
      GROUP BY pm_name
      ORDER BY pm_name
    `);

    return result.rows.map((row) => {
      const emails = row.emails ? row.emails.split(",") : [];
      const dequeEmail = emails.find((e: string) => e.toLowerCase().endsWith("@deque.com"));
      const pm_email = dequeEmail || emails[0] || "";

      return {
        pm_email,
        pm_name: row.pm_name,
        org_ids: row.org_ids ? row.org_ids.split(",").map(Number) : [],
      };
    });
  }

  async getPMPortfolioByEmail(email: string): Promise<PMPortfolio | null> {
    const pmNameResult = await this.pool.query(
      "SELECT pm_name FROM pm_assignments WHERE LOWER(pm_email) = LOWER($1) LIMIT 1",
      [email]
    );

    if (pmNameResult.rows.length === 0) return null;

    const pmName = pmNameResult.rows[0].pm_name;

    const result = await this.pool.query(
      `SELECT
        pm_name,
        STRING_AGG(DISTINCT zendesk_org_id::text, ',') as org_ids,
        STRING_AGG(DISTINCT pm_email, ',') as emails
      FROM pm_assignments
      WHERE zendesk_org_id IS NOT NULL AND pm_name = $1
      GROUP BY pm_name`,
      [pmName]
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    const emails = row.emails ? row.emails.split(",") : [];
    const dequeEmail = emails.find((e: string) => e.toLowerCase().endsWith("@deque.com"));
    const pm_email = dequeEmail || emails[0] || email;

    return {
      pm_email,
      pm_name: row.pm_name,
      org_ids: row.org_ids ? row.org_ids.split(",").map(Number) : [],
    };
  }

  async getPMAssignmentByOrgId(orgId: number): Promise<CachedPMAssignment | null> {
    const result = await this.pool.query("SELECT * FROM pm_assignments WHERE zendesk_org_id = $1", [orgId]);
    return result.rows[0] as CachedPMAssignment | null;
  }

  // ==================
  // Account Hierarchy
  // ==================

  async upsertAccountHierarchy(entries: CachedAccountHierarchy[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM account_hierarchy");

      for (const e of entries) {
        await client.query(
          `INSERT INTO account_hierarchy (account_id, account_name, parent_id, parent_name, ultimate_parent_id, ultimate_parent_name, cached_at)
           VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)`,
          [e.account_id, e.account_name, e.parent_id, e.parent_name, e.ultimate_parent_id, e.ultimate_parent_name]
        );
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async getAccountHierarchy(): Promise<CachedAccountHierarchy[]> {
    const result = await this.pool.query("SELECT * FROM account_hierarchy ORDER BY ultimate_parent_name, account_name");
    return result.rows as CachedAccountHierarchy[];
  }

  async getRelatedAccountIds(accountId: string): Promise<CachedAccountHierarchy[]> {
    if (!accountId) return [];
    const lookup = await this.pool.query(
      "SELECT ultimate_parent_id FROM account_hierarchy WHERE account_id = $1",
      [accountId]
    );
    if (lookup.rows.length === 0 || !lookup.rows[0].ultimate_parent_id) {
      return [{
        account_id: accountId,
        account_name: "",
        parent_id: null,
        parent_name: null,
        ultimate_parent_id: accountId,
        ultimate_parent_name: "",
      }];
    }
    const ultimateParentId: string = lookup.rows[0].ultimate_parent_id;
    const result = await this.pool.query(
      "SELECT * FROM account_hierarchy WHERE ultimate_parent_id = $1 ORDER BY account_name",
      [ultimateParentId]
    );
    return result.rows as CachedAccountHierarchy[];
  }

  async updateOrganizationParentName(zendeskOrgId: number, parentName: string): Promise<void> {
    await this.pool.query("UPDATE organizations SET sf_ultimate_parent_name = $1 WHERE id = $2", [parentName, zendeskOrgId]);
  }

  // ==================
  // Sync Status
  // ==================

  async updateSyncStatus(type: string, status: string, recordCount: number, errorMessage?: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO sync_status (type, last_sync, status, record_count, error_message)
       VALUES ($1, CURRENT_TIMESTAMP, $2, $3, $4)
       ON CONFLICT (type) DO UPDATE SET
         last_sync = CURRENT_TIMESTAMP,
         status = EXCLUDED.status,
         record_count = EXCLUDED.record_count,
         error_message = EXCLUDED.error_message`,
      [type, status, recordCount, errorMessage || null]
    );
  }

  async getSyncStatus(): Promise<SyncStatus[]> {
    const result = await this.pool.query("SELECT * FROM sync_status ORDER BY type");
    return result.rows as SyncStatus[];
  }

  async getLastSyncTime(type: string): Promise<string | null> {
    const result = await this.pool.query("SELECT last_sync FROM sync_status WHERE type = $1", [type]);
    return result.rows[0]?.last_sync || null;
  }

  // ==================
  // Sync Metadata
  // ==================

  async getSyncMetadata(key: string): Promise<string | null> {
    const result = await this.pool.query("SELECT value FROM sync_metadata WHERE key = $1", [key]);
    return result.rows[0]?.value || null;
  }

  async setSyncMetadata(key: string, value: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO sync_metadata (key, value, updated_at)
       VALUES ($1, $2, CURRENT_TIMESTAMP)
       ON CONFLICT (key) DO UPDATE SET
         value = EXCLUDED.value,
         updated_at = CURRENT_TIMESTAMP`,
      [key, value]
    );
  }

  // ==================
  // GitHub Issue Links
  // ==================

  async upsertGitHubLinks(links: CachedGitHubLink[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const link of links) {
        await client.query(
          `INSERT INTO github_issue_links
           (zendesk_ticket_id, github_issue_number, github_repo, github_project_title, project_status, sprint, milestone, release_version, github_url, github_updated_at, cached_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CURRENT_TIMESTAMP)
           ON CONFLICT (zendesk_ticket_id, github_issue_number, github_repo) DO UPDATE SET
             github_project_title = EXCLUDED.github_project_title,
             project_status = EXCLUDED.project_status,
             sprint = EXCLUDED.sprint,
             milestone = EXCLUDED.milestone,
             release_version = EXCLUDED.release_version,
             github_url = EXCLUDED.github_url,
             github_updated_at = EXCLUDED.github_updated_at,
             cached_at = CURRENT_TIMESTAMP`,
          [
            link.zendesk_ticket_id,
            link.github_issue_number,
            link.github_repo,
            link.github_project_title,
            link.project_status,
            link.sprint,
            link.milestone,
            link.release_version,
            link.github_url,
            link.github_updated_at,
          ]
        );
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async getGitHubLinksByTicketId(ticketId: number): Promise<CachedGitHubLink[]> {
    const result = await this.pool.query("SELECT * FROM github_issue_links WHERE zendesk_ticket_id = $1", [ticketId]);
    return result.rows as CachedGitHubLink[];
  }

  async getGitHubLinksByTicketIds(ticketIds: number[]): Promise<Map<number, CachedGitHubLink[]>> {
    if (ticketIds.length === 0) return new Map();

    // Create parameterized placeholders: $1, $2, $3, ...
    const placeholders = ticketIds.map((_, i) => `$${i + 1}`).join(",");
    const result = await this.pool.query(
      `SELECT * FROM github_issue_links WHERE zendesk_ticket_id IN (${placeholders})`,
      ticketIds
    );

    const linkMap = new Map<number, CachedGitHubLink[]>();
    for (const row of result.rows) {
      const existing = linkMap.get(row.zendesk_ticket_id) || [];
      existing.push(row as CachedGitHubLink);
      linkMap.set(row.zendesk_ticket_id, existing);
    }
    return linkMap;
  }

  async clearGitHubLinks(): Promise<void> {
    await this.pool.query("DELETE FROM github_issue_links");
  }

  async getAllTicketIds(): Promise<number[]> {
    const result = await this.pool.query("SELECT id FROM tickets");
    return result.rows.map((r) => r.id);
  }

  // ==================
  // Utility
  // ==================

  async clearAll(): Promise<void> {
    await this.pool.query(`
      DELETE FROM tickets;
      DELETE FROM organizations;
      DELETE FROM csm_assignments;
      DELETE FROM sync_status;
      DELETE FROM github_issue_links;
    `);
  }

  // ==================
  // Conversation Methods
  // ==================

  async createConversation(conversation: Omit<Conversation, "created_at" | "updated_at">): Promise<Conversation> {
    await this.pool.query(
      `INSERT INTO conversations (id, user_id, user_email, channel, metadata, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [conversation.id, conversation.user_id, conversation.user_email, conversation.channel, conversation.metadata || null]
    );
    return (await this.getConversation(conversation.id))!;
  }

  async getConversation(id: string): Promise<Conversation | null> {
    const result = await this.pool.query("SELECT * FROM conversations WHERE id = $1", [id]);
    return (result.rows[0] as Conversation) || null;
  }

  async getConversationsByUser(userEmail: string, limit: number = 50): Promise<Conversation[]> {
    const result = await this.pool.query(
      "SELECT * FROM conversations WHERE user_email = $1 ORDER BY updated_at DESC LIMIT $2",
      [userEmail, limit]
    );
    return result.rows as Conversation[];
  }

  async updateConversationTimestamp(conversationId: string): Promise<void> {
    await this.pool.query("UPDATE conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = $1", [conversationId]);
  }

  async deleteConversation(conversationId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM conversation_messages WHERE conversation_id = $1", [conversationId]);
      await client.query("DELETE FROM conversations WHERE id = $1", [conversationId]);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  // ==================
  // Conversation Messages
  // ==================

  async saveMessage(message: Omit<ConversationMessage, "id" | "created_at">): Promise<ConversationMessage> {
    const result = await this.pool.query(
      `INSERT INTO conversation_messages (conversation_id, role, content, tool_name, tool_input, tool_result, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
       RETURNING id, created_at`,
      [message.conversation_id, message.role, message.content, message.tool_name || null, message.tool_input || null, message.tool_result || null]
    );

    // Update conversation timestamp
    await this.updateConversationTimestamp(message.conversation_id);

    return {
      id: result.rows[0].id,
      conversation_id: message.conversation_id,
      role: message.role,
      content: message.content,
      tool_name: message.tool_name,
      tool_input: message.tool_input,
      tool_result: message.tool_result,
      created_at: result.rows[0].created_at,
    };
  }

  async getMessages(conversationId: string): Promise<ConversationMessage[]> {
    const result = await this.pool.query(
      "SELECT * FROM conversation_messages WHERE conversation_id = $1 ORDER BY created_at ASC",
      [conversationId]
    );
    return result.rows as ConversationMessage[];
  }

  async getRecentMessages(conversationId: string, limit: number = 20): Promise<ConversationMessage[]> {
    const result = await this.pool.query(
      `SELECT * FROM conversation_messages
       WHERE conversation_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [conversationId, limit]
    );
    return result.rows.reverse() as ConversationMessage[];
  }

  async getUserPreferences(email: string): Promise<UserPreferences | null> {
    const result = await this.pool.query("SELECT * FROM user_preferences WHERE email = $1", [email]);
    return result.rows[0] || null;
  }

  async upsertUserPreferences(prefs: Omit<UserPreferences, "updated_at">): Promise<void> {
    await this.pool.query(
      `INSERT INTO user_preferences (email, role, calendly_url, calendly_token, updated_at)
       VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
       ON CONFLICT(email) DO UPDATE SET
         role = EXCLUDED.role,
         calendly_url = EXCLUDED.calendly_url,
         calendly_token = EXCLUDED.calendly_token,
         updated_at = CURRENT_TIMESTAMP`,
      [prefs.email, prefs.role || null, prefs.calendly_url || null, prefs.calendly_token || null]
    );
  }

  // ----- Org Contacts -----

  async upsertOrgContacts(contacts: CachedOrgContact[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM org_contacts");
      for (const c of contacts) {
        await client.query(
          `INSERT INTO org_contacts (keycloak_id, contact_id, email, name, title, account_id, account_name, cached_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)`,
          [c.keycloak_id, c.contact_id, c.email, c.name, c.title, c.account_id, c.account_name]
        );
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async getOrgContactsByKeycloakIds(keycloakIds: string[]): Promise<Map<string, CachedOrgContact>> {
    const map = new Map<string, CachedOrgContact>();
    if (keycloakIds.length === 0) return map;
    const result = await this.pool.query(
      "SELECT * FROM org_contacts WHERE keycloak_id = ANY($1::text[])",
      [keycloakIds]
    );
    for (const r of result.rows as CachedOrgContact[]) map.set(r.keycloak_id, r);
    return map;
  }

  async getOrgContactsByAccountIds(accountIds: string[]): Promise<CachedOrgContact[]> {
    if (accountIds.length === 0) return [];
    const result = await this.pool.query(
      "SELECT * FROM org_contacts WHERE account_id = ANY($1::text[]) ORDER BY name",
      [accountIds]
    );
    return result.rows as CachedOrgContact[];
  }

  async countOrgContacts(): Promise<number> {
    const result = await this.pool.query("SELECT COUNT(*)::int as n FROM org_contacts");
    return result.rows[0].n;
  }

  // ----- Product User Activity -----

  async upsertProductUserActivity(rows: CachedProductUserActivity[]): Promise<void> {
    if (rows.length === 0) return;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const r of rows) {
        await client.query(
          `INSERT INTO product_user_activity (product_slug, org_key, keycloak_id, last_seen, event_count_90d, cached_at)
           VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
           ON CONFLICT (product_slug, org_key, keycloak_id) DO UPDATE SET
             last_seen = EXCLUDED.last_seen,
             event_count_90d = EXCLUDED.event_count_90d,
             cached_at = CURRENT_TIMESTAMP`,
          [r.product_slug, r.org_key, r.keycloak_id, r.last_seen, r.event_count_90d]
        );
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async deleteProductUserActivityByProduct(productSlug: string): Promise<void> {
    await this.pool.query("DELETE FROM product_user_activity WHERE product_slug = $1", [productSlug]);
  }

  async getProductUserActivity(productSlug: string, orgKeys: string[]): Promise<CachedProductUserActivity[]> {
    if (orgKeys.length === 0) return [];
    const result = await this.pool.query(
      `SELECT product_slug, org_key, keycloak_id,
              TO_CHAR(last_seen, 'YYYY-MM-DD') as last_seen,
              event_count_90d, cached_at
       FROM product_user_activity
       WHERE product_slug = $1 AND org_key = ANY($2::text[])
       ORDER BY event_count_90d DESC`,
      [productSlug, orgKeys]
    );
    return result.rows as CachedProductUserActivity[];
  }

  async getProductUserActivityByKeycloakIds(
    productSlug: string,
    keycloakIds: string[]
  ): Promise<CachedProductUserActivity[]> {
    if (keycloakIds.length === 0) return [];
    const result = await this.pool.query(
      `SELECT product_slug,
              MAX(org_key) AS org_key,
              keycloak_id,
              TO_CHAR(MAX(last_seen), 'YYYY-MM-DD') as last_seen,
              SUM(event_count_90d)::int as event_count_90d,
              MAX(cached_at) as cached_at
       FROM product_user_activity
       WHERE product_slug = $1 AND keycloak_id = ANY($2::text[])
       GROUP BY product_slug, keycloak_id
       ORDER BY event_count_90d DESC`,
      [productSlug, keycloakIds]
    );
    return result.rows as CachedProductUserActivity[];
  }

  async countProductUserActivity(productSlug?: string): Promise<number> {
    if (productSlug) {
      const r = await this.pool.query(
        "SELECT COUNT(*)::int as n FROM product_user_activity WHERE product_slug = $1",
        [productSlug]
      );
      return r.rows[0].n;
    }
    const r = await this.pool.query("SELECT COUNT(*)::int as n FROM product_user_activity");
    return r.rows[0].n;
  }

  async getActiveUserCountsByAccountIds(accountIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const id of accountIds) out.set(id, 0);
    if (accountIds.length === 0) return out;
    const result = await this.pool.query(
      `SELECT oc.account_id AS account_id, COUNT(DISTINCT pua.keycloak_id)::int AS n
       FROM org_contacts oc
       INNER JOIN product_user_activity pua ON pua.keycloak_id = oc.keycloak_id
       WHERE oc.account_id = ANY($1::text[])
       AND pua.event_count_90d > 0
       GROUP BY oc.account_id`,
      [accountIds]
    );
    for (const r of result.rows) out.set(r.account_id, r.n);
    return out;
  }

  // ─── Deployment Templates (Phase 2) ─────────────────────────────────────

  async listDeploymentTemplates(filter?: {
    product?: string;
    deployment_type?: DeploymentType;
    is_active?: boolean;
  }): Promise<DeploymentTemplate[]> {
    const where: string[] = [];
    const params: any[] = [];
    if (filter?.product) {
      params.push(filter.product);
      where.push(`product = $${params.length}`);
    }
    if (filter?.deployment_type) {
      params.push(filter.deployment_type);
      where.push(`deployment_type = $${params.length}`);
    }
    if (filter?.is_active !== undefined) {
      params.push(filter.is_active);
      where.push(`is_active = $${params.length}`);
    }
    const sql = `SELECT * FROM deployment_templates ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY product, deployment_type, version DESC`;
    const r = await this.pool.query(sql, params);
    return r.rows.map(rowToTemplatePg);
  }

  async getDeploymentTemplate(id: number): Promise<DeploymentTemplate | null> {
    const r = await this.pool.query("SELECT * FROM deployment_templates WHERE id = $1", [id]);
    return r.rows[0] ? rowToTemplatePg(r.rows[0]) : null;
  }

  async createDeploymentTemplate(
    template: Omit<DeploymentTemplate, "id" | "created_at" | "updated_at">,
    items: Array<Omit<DeploymentTemplateItem, "id" | "template_id" | "parent_id"> & {
      parent_index: number | null;
    }>
  ): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const tplResult = await client.query(
        `INSERT INTO deployment_templates
           (product, deployment_type, name, version, is_active, description, source_file, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [
          template.product,
          template.deployment_type,
          template.name,
          template.version,
          template.is_active,
          template.description,
          template.source_file,
          template.created_by,
        ]
      );
      const templateId: number = parseInt(tplResult.rows[0].id, 10);
      const dbIds: number[] = [];
      for (const it of items) {
        const parentId = it.parent_index !== null ? dbIds[it.parent_index] : null;
        const r = await client.query(
          `INSERT INTO deployment_template_items
             (template_id, parent_id, item_id, position, activity_type, description,
              target_outcome, default_deque_role, default_estimated_days, notes)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING id`,
          [
            templateId,
            parentId,
            it.item_id,
            it.position,
            it.activity_type,
            it.description,
            it.target_outcome,
            it.default_deque_role,
            it.default_estimated_days,
            it.notes,
          ]
        );
        dbIds.push(parseInt(r.rows[0].id, 10));
      }
      await client.query("COMMIT");
      return templateId;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async updateDeploymentTemplate(
    id: number,
    updates: Partial<Pick<DeploymentTemplate, "name" | "description" | "is_active">>
  ): Promise<void> {
    const sets: string[] = [];
    const params: any[] = [];
    if (updates.name !== undefined) {
      params.push(updates.name);
      sets.push(`name = $${params.length}`);
    }
    if (updates.description !== undefined) {
      params.push(updates.description);
      sets.push(`description = $${params.length}`);
    }
    if (updates.is_active !== undefined) {
      params.push(updates.is_active);
      sets.push(`is_active = $${params.length}`);
    }
    if (sets.length === 0) return;
    sets.push(`updated_at = CURRENT_TIMESTAMP`);
    params.push(id);
    await this.pool.query(
      `UPDATE deployment_templates SET ${sets.join(", ")} WHERE id = $${params.length}`,
      params
    );
  }

  async listDeploymentTemplateItems(templateId: number): Promise<DeploymentTemplateItem[]> {
    const r = await this.pool.query(
      "SELECT * FROM deployment_template_items WHERE template_id = $1 ORDER BY position ASC, id ASC",
      [templateId]
    );
    return r.rows.map(rowToTemplateItemPg);
  }

  async addDeploymentTemplateItem(item: Omit<DeploymentTemplateItem, "id">): Promise<number> {
    const r = await this.pool.query(
      `INSERT INTO deployment_template_items
         (template_id, parent_id, item_id, position, activity_type, description,
          target_outcome, default_deque_role, default_estimated_days, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id`,
      [
        item.template_id,
        item.parent_id,
        item.item_id,
        item.position,
        item.activity_type,
        item.description,
        item.target_outcome,
        item.default_deque_role,
        item.default_estimated_days,
        item.notes,
      ]
    );
    return parseInt(r.rows[0].id, 10);
  }

  async updateDeploymentTemplateItem(
    id: number,
    updates: Partial<Omit<DeploymentTemplateItem, "id" | "template_id">>
  ): Promise<void> {
    const allowed: Array<keyof typeof updates> = [
      "parent_id",
      "item_id",
      "position",
      "activity_type",
      "description",
      "target_outcome",
      "default_deque_role",
      "default_estimated_days",
      "notes",
    ];
    const sets: string[] = [];
    const params: any[] = [];
    for (const key of allowed) {
      if (updates[key] !== undefined) {
        params.push(updates[key]);
        sets.push(`${key} = $${params.length}`);
      }
    }
    if (sets.length === 0) return;
    params.push(id);
    await this.pool.query(
      `UPDATE deployment_template_items SET ${sets.join(", ")} WHERE id = $${params.length}`,
      params
    );
  }

  async deleteDeploymentTemplateItem(id: number): Promise<void> {
    await this.pool.query("DELETE FROM deployment_template_items WHERE id = $1", [id]);
  }

  // ─── Deployment Plans (Phase 3) ─────────────────────────────────────────

  async listDeploymentPlans(filter?: {
    tsa_email?: string;
    ie_email?: string;
    account_id?: string;
    opportunity_id?: string;
    status?: PlanStatus;
  }): Promise<DeploymentPlan[]> {
    const where: string[] = [];
    const params: any[] = [];
    if (filter?.tsa_email) {
      params.push(filter.tsa_email);
      where.push(`LOWER(tsa_email) = LOWER($${params.length})`);
    }
    if (filter?.ie_email) {
      params.push(filter.ie_email);
      where.push(`LOWER(ie_email) = LOWER($${params.length})`);
    }
    if (filter?.account_id) {
      params.push(filter.account_id);
      where.push(`account_id = $${params.length}`);
    }
    if (filter?.opportunity_id) {
      params.push(filter.opportunity_id);
      where.push(`opportunity_id = $${params.length}`);
    }
    if (filter?.status) {
      params.push(filter.status);
      where.push(`status = $${params.length}`);
    }
    const sql = `SELECT * FROM deployment_plans ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC`;
    const r = await this.pool.query(sql, params);
    return r.rows.map(rowToPlanPg);
  }

  async getDeploymentPlan(id: number): Promise<DeploymentPlan | null> {
    const r = await this.pool.query("SELECT * FROM deployment_plans WHERE id = $1", [id]);
    return r.rows[0] ? rowToPlanPg(r.rows[0]) : null;
  }

  async createDeploymentPlanFromTemplate(
    plan: Omit<DeploymentPlan, "id" | "created_at" | "updated_at">,
    templateItemsInOrder: DeploymentTemplateItem[]
  ): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const planResult = await client.query(
        `INSERT INTO deployment_plans
          (template_id, opportunity_id, opportunity_name, product, account_id, account_name,
           tsa_email, ie_email, status, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [
          plan.template_id,
          plan.opportunity_id,
          plan.opportunity_name,
          plan.product,
          plan.account_id,
          plan.account_name,
          plan.tsa_email,
          plan.ie_email,
          plan.status,
          plan.created_by,
        ]
      );
      const planId = parseInt(planResult.rows[0].id, 10);

      const templateIdToPlanItemId = new Map<number, number>();
      for (const tItem of templateItemsInOrder) {
        const parentPlanItemId =
          tItem.parent_id !== null ? templateIdToPlanItemId.get(tItem.parent_id) ?? null : null;
        const itemResult = await client.query(
          `INSERT INTO deployment_plan_items
            (plan_id, template_item_id, parent_id, item_id, position, activity_type,
             description, target_outcome, progress_status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'not_started') RETURNING id`,
          [
            planId,
            tItem.id,
            parentPlanItemId,
            tItem.item_id,
            tItem.position,
            tItem.activity_type,
            tItem.description,
            tItem.target_outcome,
          ]
        );
        templateIdToPlanItemId.set(tItem.id, parseInt(itemResult.rows[0].id, 10));
      }
      await client.query("COMMIT");
      return planId;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async updateDeploymentPlan(
    id: number,
    updates: Partial<Pick<DeploymentPlan, "status" | "tsa_email" | "ie_email">>
  ): Promise<void> {
    const sets: string[] = [];
    const params: any[] = [];
    if (updates.status !== undefined) {
      params.push(updates.status);
      sets.push(`status = $${params.length}`);
    }
    if (updates.tsa_email !== undefined) {
      params.push(updates.tsa_email);
      sets.push(`tsa_email = $${params.length}`);
    }
    if (updates.ie_email !== undefined) {
      params.push(updates.ie_email);
      sets.push(`ie_email = $${params.length}`);
    }
    if (sets.length === 0) return;
    sets.push(`updated_at = CURRENT_TIMESTAMP`);
    params.push(id);
    await this.pool.query(
      `UPDATE deployment_plans SET ${sets.join(", ")} WHERE id = $${params.length}`,
      params
    );
  }

  async deleteDeploymentPlan(id: number): Promise<void> {
    await this.pool.query("DELETE FROM deployment_plans WHERE id = $1", [id]);
  }

  async listDeploymentPlanItems(planId: number): Promise<DeploymentPlanItem[]> {
    const r = await this.pool.query(
      "SELECT * FROM deployment_plan_items WHERE plan_id = $1 ORDER BY position ASC, id ASC",
      [planId]
    );
    return r.rows.map(rowToPlanItemPg);
  }

  async getDeploymentPlanItem(id: number): Promise<DeploymentPlanItem | null> {
    const r = await this.pool.query("SELECT * FROM deployment_plan_items WHERE id = $1", [id]);
    return r.rows.length > 0 ? rowToPlanItemPg(r.rows[0]) : null;
  }

  async updateDeploymentPlanItem(
    id: number,
    updates: Partial<Pick<
      DeploymentPlanItem,
      | "description"
      | "target_outcome"
      | "progress_status"
      | "notes"
      | "deque_responsible"
      | "customer_responsible"
      | "start_date"
      | "end_date"
      | "estimated_days"
      | "actual_days"
    >>
  ): Promise<DeploymentPlanItem | null> {
    const cols: Array<keyof typeof updates> = [
      "description",
      "target_outcome",
      "progress_status",
      "notes",
      "deque_responsible",
      "customer_responsible",
      "start_date",
      "end_date",
      "estimated_days",
      "actual_days",
    ];
    const sets: string[] = [];
    const params: any[] = [];
    for (const c of cols) {
      if (updates[c] !== undefined) {
        params.push(updates[c]);
        sets.push(`${c} = $${params.length}`);
      }
    }
    if (sets.length === 0) return this.getDeploymentPlanItem(id);
    sets.push("updated_at = CURRENT_TIMESTAMP");
    params.push(id);
    await this.pool.query(
      `UPDATE deployment_plan_items SET ${sets.join(", ")} WHERE id = $${params.length}`,
      params
    );
    return this.getDeploymentPlanItem(id);
  }

  async addDeploymentPlanItem(
    item: Omit<DeploymentPlanItem, "id" | "updated_at" | "position" | "template_item_id"> & {
      template_item_id?: number | null;
      position?: number;
    }
  ): Promise<number> {
    let position = item.position;
    if (position === undefined) {
      const r = await this.pool.query(
        `SELECT COALESCE(MAX(position), -1) + 1 AS next_pos
           FROM deployment_plan_items
          WHERE plan_id = $1 AND parent_id IS NOT DISTINCT FROM $2`,
        [item.plan_id, item.parent_id]
      );
      position = r.rows[0]?.next_pos ?? 0;
    }
    const r = await this.pool.query(
      `INSERT INTO deployment_plan_items
         (plan_id, template_item_id, parent_id, item_id, position, activity_type,
          description, target_outcome, progress_status, notes,
          deque_responsible, customer_responsible,
          start_date, end_date, estimated_days, actual_days)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
       RETURNING id`,
      [
        item.plan_id,
        item.template_item_id ?? null,
        item.parent_id,
        item.item_id,
        position,
        item.activity_type,
        item.description,
        item.target_outcome,
        item.progress_status,
        item.notes,
        item.deque_responsible,
        item.customer_responsible,
        item.start_date,
        item.end_date,
        item.estimated_days,
        item.actual_days,
      ]
    );
    const raw = r.rows[0].id;
    return typeof raw === "string" ? parseInt(raw, 10) : raw;
  }

  async deleteDeploymentPlanItem(id: number): Promise<void> {
    await this.pool.query("DELETE FROM deployment_plan_items WHERE id = $1", [id]);
  }

  async logDeploymentAudit(entry: Omit<DeploymentAuditEntry, "id" | "created_at">): Promise<void> {
    await this.pool.query(
      `INSERT INTO deployment_audit
         (plan_id, plan_item_id, template_id, template_item_id, actor_email, action, details_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        entry.plan_id,
        entry.plan_item_id,
        entry.template_id,
        entry.template_item_id,
        entry.actor_email,
        entry.action,
        entry.details_json,
      ]
    );
  }

  async listDeploymentAudit(filter: {
    plan_id: number;
    plan_item_id?: number | null;
    limit?: number;
  }): Promise<DeploymentAuditEntry[]> {
    const limit = filter.limit ?? 200;
    const params: any[] = [filter.plan_id];
    let sql = "SELECT * FROM deployment_audit WHERE plan_id = $1";
    if (filter.plan_item_id !== undefined) {
      if (filter.plan_item_id === null) {
        sql += " AND plan_item_id IS NULL";
      } else {
        params.push(filter.plan_item_id);
        sql += ` AND plan_item_id = $${params.length}`;
      }
    }
    params.push(limit);
    sql += ` ORDER BY id DESC LIMIT $${params.length}`;
    const r = await this.pool.query(sql, params);
    return r.rows.map(rowToAuditEntryPg);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

function rowToAuditEntryPg(row: any): DeploymentAuditEntry {
  const i = (v: any) => (v === null || v === undefined ? null : typeof v === "string" ? parseInt(v, 10) : v);
  return {
    id: i(row.id) ?? undefined,
    plan_id: i(row.plan_id),
    plan_item_id: i(row.plan_item_id),
    template_id: i(row.template_id),
    template_item_id: i(row.template_item_id),
    actor_email: row.actor_email,
    action: row.action,
    details_json: row.details_json,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

function rowToTemplatePg(row: any): DeploymentTemplate {
  return {
    id: typeof row.id === "string" ? parseInt(row.id, 10) : row.id,
    product: row.product,
    deployment_type: row.deployment_type,
    name: row.name,
    version: row.version,
    is_active: row.is_active === true,
    description: row.description,
    source_file: row.source_file,
    created_by: row.created_by,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

function rowToTemplateItemPg(row: any): DeploymentTemplateItem {
  return {
    id: typeof row.id === "string" ? parseInt(row.id, 10) : row.id,
    template_id: typeof row.template_id === "string" ? parseInt(row.template_id, 10) : row.template_id,
    parent_id:
      row.parent_id === null
        ? null
        : typeof row.parent_id === "string"
        ? parseInt(row.parent_id, 10)
        : row.parent_id,
    item_id: row.item_id,
    position: row.position,
    activity_type: row.activity_type,
    description: row.description,
    target_outcome: row.target_outcome,
    default_deque_role: row.default_deque_role,
    default_estimated_days: row.default_estimated_days,
    notes: row.notes,
  };
}

function rowToPlanPg(row: any): DeploymentPlan {
  const i = (v: any) => (typeof v === "string" ? parseInt(v, 10) : v);
  return {
    id: i(row.id),
    template_id: i(row.template_id),
    opportunity_id: row.opportunity_id,
    opportunity_name: row.opportunity_name,
    product: row.product,
    account_id: row.account_id,
    account_name: row.account_name,
    tsa_email: row.tsa_email,
    ie_email: row.ie_email,
    status: row.status as PlanStatus,
    created_by: row.created_by,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

function rowToPlanItemPg(row: any): DeploymentPlanItem {
  const i = (v: any) => (v === null ? null : typeof v === "string" ? parseInt(v, 10) : v);
  return {
    id: i(row.id),
    plan_id: i(row.plan_id),
    template_item_id: i(row.template_item_id),
    parent_id: i(row.parent_id),
    item_id: row.item_id,
    position: row.position,
    activity_type: row.activity_type,
    description: row.description,
    target_outcome: row.target_outcome,
    progress_status: row.progress_status,
    notes: row.notes,
    deque_responsible: row.deque_responsible,
    customer_responsible: row.customer_responsible,
    start_date: row.start_date instanceof Date ? row.start_date.toISOString().slice(0, 10) : row.start_date,
    end_date: row.end_date instanceof Date ? row.end_date.toISOString().slice(0, 10) : row.end_date,
    estimated_days: row.estimated_days,
    actual_days: row.actual_days,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

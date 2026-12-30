declare module "pg" {
  interface QueryResult {
    rows: Array<Record<string, unknown>>;
    rowCount: number | null;
  }
  interface PgClient {
    connect(): Promise<void>;
    query(sql: string, params?: unknown[]): Promise<QueryResult>;
    end(): Promise<void>;
  }
  interface ClientConstructor {
    new (config: { connectionString?: string }): PgClient;
  }
  const pg: { Client: ClientConstructor };
  export default pg;
}

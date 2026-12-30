declare class KioskSqlite {
  constructor(filename: string);
  pragma(source: string, options?: { simple?: boolean }): unknown;
  exec(sql: string): void;
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
    run(...args: unknown[]): unknown;
  };
  transaction<T>(fn: () => T): (() => T) & { immediate(): T };
  close(): void;
}

declare module "better-sqlite3" {
  export default KioskSqlite;
}

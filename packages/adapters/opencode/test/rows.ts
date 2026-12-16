
export type Label = (what: string) => string;

export interface Row {
  readonly name: string;
  run(at: Label): Promise<void> | void;
}

export async function runRows(rows: readonly Row[]): Promise<void> {
  for (const row of rows) {
    const at: Label = what => `row: ${row.name}: ${what}`;
    try {
      await row.run(at);
    } catch (error) {
      if (error instanceof Error && !error.message.startsWith(`row: ${row.name}`)) {
        error.message = at(error.message);
      }
      throw error;
    }
  }
}


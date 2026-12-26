// A small port of Go's `flag` package, enough for the operator CLIs
// (scripts/admin.ts, scripts/verify-restore.ts) to accept the same command
// lines and print the same usage/errors as the Go binaries did:
// `-name value`, `-name=value`, `--name value`, bool flags, parsing stops at
// the first non-flag argument or `--`, `-h`/`-help` prints usage and exits 0,
// any other error prints the error plus usage and exits 2 (ExitOnError).

export interface Output {
  write(s: string): void;
}

/** Thrown to end the command with a process exit code (Go: os.Exit). */
export class Exit extends Error {
  constructor(public readonly code: number) {
    super(`exit ${code}`);
  }
}

interface Flag {
  name: string;
  usage: string;
  kind: 'string' | 'bool';
  defValue: string;
  value: string | boolean;
}

// Go strconv.ParseBool.
function parseBool(s: string): boolean | null {
  if (['1', 't', 'T', 'TRUE', 'true', 'True'].includes(s)) return true;
  if (['0', 'f', 'F', 'FALSE', 'false', 'False'].includes(s)) return false;
  return null;
}

// Go %q for the plain strings these CLIs print.
export function goQuote(s: string): string {
  return JSON.stringify(s);
}

export class FlagSet {
  private flags = new Map<string, Flag>();
  private rest: string[] = [];
  /** Replaces the default "Usage of <name>:" + defaults output (Go: FlagSet.Usage). */
  usage: (() => void) | null = null;

  constructor(
    readonly name: string,
    private readonly out: Output,
  ) {}

  string(name: string, def: string, usage: string): () => string {
    const f: Flag = { name, usage, kind: 'string', defValue: def, value: def };
    this.flags.set(name, f);
    return () => f.value as string;
  }

  bool(name: string, def: boolean, usage: string): () => boolean {
    const f: Flag = { name, usage, kind: 'bool', defValue: String(def), value: def };
    this.flags.set(name, f);
    return () => f.value as boolean;
  }

  args(): string[] {
    return this.rest;
  }

  printDefaults(): void {
    for (const f of [...this.flags.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      let line = `  -${f.name}`;
      if (f.kind === 'string') line += ' string';
      // Boolean flags of one ASCII letter are so common we treat them
      // specially, putting their usage on the same line (Go does the same).
      line += line.length <= 4 ? '\t' : '\n    \t';
      line += f.usage.replaceAll('\n', '\n    \t');
      const zero = f.kind === 'bool' ? f.defValue === 'false' : f.defValue === '';
      if (!zero) line += f.kind === 'string' ? ` (default ${goQuote(f.defValue)})` : ` (default ${f.defValue})`;
      this.out.write(line + '\n');
    }
  }

  private defaultUsage(): void {
    if (this.name === '') this.out.write('Usage:\n');
    else this.out.write(`Usage of ${this.name}:\n`);
    this.printDefaults();
  }

  private callUsage(): void {
    if (this.usage) this.usage();
    else this.defaultUsage();
  }

  private fail(msg: string): never {
    this.out.write(msg + '\n');
    this.callUsage();
    throw new Exit(2);
  }

  /** Go: FlagSet.Parse with ExitOnError. */
  parse(argv: string[]): void {
    const args = [...argv];
    while (args.length > 0) {
      const s = args[0];
      if (s.length < 2 || s[0] !== '-') break;
      let numMinuses = 1;
      if (s[1] === '-') {
        numMinuses++;
        if (s.length === 2) {
          args.shift();
          break;
        }
      }
      let name = s.slice(numMinuses);
      if (name.length === 0 || name[0] === '-' || name[0] === '=') this.fail(`bad flag syntax: ${s}`);
      args.shift();
      let hasValue = false;
      let value = '';
      const eq = name.indexOf('=');
      if (eq > 0) {
        value = name.slice(eq + 1);
        hasValue = true;
        name = name.slice(0, eq);
      }
      const f = this.flags.get(name);
      if (!f) {
        if (name === 'help' || name === 'h') {
          this.callUsage();
          throw new Exit(0);
        }
        this.fail(`flag provided but not defined: -${name}`);
      }
      if (f.kind === 'bool') {
        if (hasValue) {
          const b = parseBool(value);
          if (b === null) this.fail(`invalid boolean value ${goQuote(value)} for -${name}: parse error`);
          f.value = b;
        } else {
          f.value = true;
        }
      } else {
        if (!hasValue && args.length > 0) {
          hasValue = true;
          value = args.shift()!;
        }
        if (!hasValue) this.fail(`flag needs an argument: -${name}`);
        f.value = value;
      }
    }
    this.rest = args;
  }
}

/** Go fmt %-Ns: left-justify s in a field of width n. */
export function padRight(s: string, n: number): string {
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}

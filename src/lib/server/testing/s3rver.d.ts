// s3rver ships no types; the slice the S3 protocol tests use (paste#21).
declare module 's3rver' {
  export default class S3rver {
    constructor(options: { port?: number; address?: string; silent?: boolean; directory?: string; [k: string]: unknown });
    run(): Promise<{ address: string; port: number }>;
    close(): Promise<void>;
  }
}

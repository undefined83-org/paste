// write-file-atomic ships no bundled TypeScript declarations.
declare module 'write-file-atomic' {
  interface WriteOptions {
    encoding?: BufferEncoding | null;
    mode?: number;
    fsync?: boolean;
  }
  interface WriteFileAtomic {
    (filename: string, data: string | Uint8Array, options?: WriteOptions): Promise<void>;
    sync(filename: string, data: string | Uint8Array, options?: WriteOptions): void;
  }
  const writeFileAtomic: WriteFileAtomic;
  export default writeFileAtomic;
}

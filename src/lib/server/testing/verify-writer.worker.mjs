// Worker thread for the verify concurrency tests: drives the REAL Store
// (src/lib/server/storage) from another thread so the verifier in the test
// thread races genuinely concurrent writers, as the Go goroutines did.
// Started with --experimental-transform-types and ts-register.mjs.
import { parentPort, workerData } from 'node:worker_threads';

const { Store } = await import('../storage/index.ts');
const { dir, worker, rounds, prefix, edit, attach, strict } = workerData;
const store = Store.open(dir);

const paste = (id, w) => ({
  id, kind: 'text', filename: id + '.txt', contentType: 'text/plain', size: w.size, blobRef: w.ref,
  language: '', visibility: 'public', ownerId: '', ownerName: '', createdAt: new Date(), updatedAt: null, expiresAt: null,
});

let error = null;
try {
  for (let round = 0; round < rounds; round++) {
    const id = `${prefix}${String(worker).padStart(2, '0')}${String(round).padStart(4, '0')}`;
    try {
      const bw = store.putBlob(id, `body ${id}`);
      store.createPaste(paste(id, bw));
      if (edit) {
        // An EDIT: a new version must become a new path, so the old blob is
        // never overwritten under a committed row.
        const edited = store.putBlob(id, `edited ${id} at ${round}`);
        store.updatePaste(paste(id, edited));
      }
      if (attach) store.addAttachment(id, 'a.txt', 'text/plain', `attached ${id}`);
      // Delete half of them, so the run exercises the row-then-blob deletion
      // ordering that produces unreferenced residue.
      if (round % 2 === 0) store.deletePaste(id);
    } catch (e) {
      if (strict) throw new Error(`${id}: ${e.message}`);
      break;
    }
    // Yield so the verifier thread interleaves with individual operations.
    await new Promise((r) => setImmediate(r));
  }
} catch (e) {
  error = e.message;
} finally {
  store.close();
}
parentPort.postMessage({ error });

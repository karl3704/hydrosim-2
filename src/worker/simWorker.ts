import { type WorkerCommand, type WorkerEvent } from './protocol';
import { SimWorkerRuntime } from './workerRuntime';

interface DedicatedWorkerScopeLike {
  postMessage(message: WorkerEvent, transfer: Transferable[]): void;
  onmessage: ((event: MessageEvent<WorkerCommand>) => void) | null;
}

const workerScope = self as unknown as DedicatedWorkerScopeLike;

const runtime = new SimWorkerRuntime({
  postEvent: (event, transfer) => {
    workerScope.postMessage(event, transfer);
  },
});

workerScope.onmessage = (event: MessageEvent<WorkerCommand>) => {
  runtime.handleCommand(event.data);
};

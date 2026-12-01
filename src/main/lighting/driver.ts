// The interface between the output manager and one DMX output's driver.

import type { TestOutputProof } from '../../shared/ipc'
import type { DmxOutput } from '../../shared/schema'
import type { Logger } from '../context'

export interface DmxDriver {
  /**
   * Hand over one 512-byte universe. Must return quickly and never block on I/O: drivers drop a
   * frame rather than queue without bound. Throwing (or calling `onFault`) marks the driver failed;
   * the manager closes it and retries with backoff.
   */
  send(universe: Uint8Array, blackout?: boolean): void
  /** Release the socket / port. Must settle; the manager bounds the wait anyway. */
  close(): Promise<void>
  /**
   * lighting.testOutput: send `universe` now and resolve once the transport has taken it, saying
   * what that proves; reject with the reason when it did not. The manager bounds the wait.
   */
  probe?(universe: Uint8Array): Promise<TestProof>
}

export interface TestProof {
  proof: TestOutputProof
  message: string
}

export interface DriverContext {
  /** Report an asynchronous failure (socket error, port unplugged). Calling it more than once is harmless. */
  onFault(error: Error): void
  /**
   * Report a SOFT failure: frames are not getting through (e.g. a UDP send failed with
   * ENETUNREACH) but the driver itself is fine and keeps sending every frame. Call with the error
   * when sends start failing and with null on the first send that succeeds again. The manager
   * marks the output 'failing' meanwhile and never reopens it for this.
   */
  onSendError(error: Error | null): void
  log: Logger
}

/** Opens a driver for an output. Rejects (or hangs, which the manager times out) on failure. */
export type DriverFactory = (output: DmxOutput, ctx: DriverContext) => Promise<DmxDriver>

export function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

/** Gives up on an answer that may never come. */
export function inTime<T>(work: Promise<T>, ms: number, failure: () => Error = () => new Error('RPC did not answer')): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(failure()), ms)
    work.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

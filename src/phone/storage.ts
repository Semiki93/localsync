type Name = 'kv' | 'fingerprints' | 'synced' | 'history'

let database: Promise<IDBDatabase> | null = null

const open = () =>
  (database ??= new Promise((done, fail) => {
    const request = indexedDB.open('localsync', 1)
    request.onupgradeneeded = () => {
      for (const name of ['kv', 'fingerprints', 'synced', 'history']) request.result.createObjectStore(name)
    }
    request.onsuccess = () => done(request.result)
    request.onerror = () => fail(request.error)
  }))

async function run<T>(name: Name, mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T> | void) {
  const db = await open()
  return new Promise<T>((done, fail) => {
    const tx = db.transaction(name, mode)
    const request = work(tx.objectStore(name))
    tx.oncomplete = () => done(request?.result as T)
    tx.onerror = tx.onabort = () => fail(tx.error)
  })
}

export const get = <T>(name: Name, key: string) => run<T | undefined>(name, 'readonly', (s) => s.get(key))
export const all = <T>(name: Name) => run<T[]>(name, 'readonly', (s) => s.getAll())
export const keys = (name: Name) => run<IDBValidKey[]>(name, 'readonly', (s) => s.getAllKeys())
export const put = (name: Name, key: string, value: unknown) => run(name, 'readwrite', (s) => s.put(value, key))
export const clear = (name: Name) => run(name, 'readwrite', (s) => s.clear())

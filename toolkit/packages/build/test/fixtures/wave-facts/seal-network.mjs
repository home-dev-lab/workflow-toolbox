// Subprocess tests install this independently of CLI behavior, including mutation runs.
globalThis.fetch = async () => { throw new Error('test network is sealed') }

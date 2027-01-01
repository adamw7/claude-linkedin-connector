/**
 * Node's HTTP modules, loaded when they are first needed. Not with an import statement: to export its WebSocket client from `node:http`, Node
 * loads all of undici, which took nearly a tenth of the time a local server needs to start, and Claude waits for that. Most
 * conversations never sign in or open a link.
 */
export const nodeHttp = (): typeof import('node:http') => process.getBuiltinModule('node:http');
export const nodeHttps = (): typeof import('node:https') => process.getBuiltinModule('node:https');

import { readFile } from 'node:fs/promises'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { Api } from './api.js'
import { createServer } from './mcp.js'

const config = process.env.ONEC_CONFIG
  ? JSON.parse(await readFile(process.env.ONEC_CONFIG,'utf8'))
  : {publicDemo:true,profiles:{demo:{}},methods:{}}
const api = new Api(config)
const server = createServer(api)
server.server.onclose ??= () => { void api.dispatcher.close() }
await server.connect(new StdioServerTransport())

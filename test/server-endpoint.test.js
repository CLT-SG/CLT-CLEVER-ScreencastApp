'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const { canonicalPayload, verifyServerEndpoint } = require('../lib/server-endpoint')

function sign(endpoint, secret) {
  return crypto.createHmac('sha256', secret).update(JSON.stringify(canonicalPayload(endpoint))).digest('hex')
}

test('screencast accepts signed endpoint updates and rejects unsigned ones', () => {
  const endpoint = {
    revision: 3,
    host: 'clever-server.local',
    port: 443,
    protocol: 'https',
    internalUrl: 'https://clever-server.local',
    externalUrl: 'https://clever-server.local',
    websocketUrl: 'wss://clever-server.local:8840',
    webrtcUrl: 'https://clever-server.local'
  }
  endpoint.signature = sign(endpoint, 'endpoint-secret')
  assert.equal(verifyServerEndpoint(endpoint, 'endpoint-secret'), true)
  assert.equal(verifyServerEndpoint(endpoint, 'wrong-secret'), false)
  endpoint.host = 'evil.example'
  assert.equal(verifyServerEndpoint(endpoint, 'endpoint-secret'), false)
})

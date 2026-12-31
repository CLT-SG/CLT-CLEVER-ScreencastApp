'use strict'

const crypto = require('crypto')

function canonicalPayload(endpoint) {
  const payload = {
    revision: endpoint.revision,
    host: endpoint.host,
    port: endpoint.port,
    protocol: endpoint.protocol,
    internalUrl: endpoint.internalUrl,
    externalUrl: endpoint.externalUrl,
    websocketUrl: endpoint.websocketUrl,
    webrtcUrl: endpoint.webrtcUrl
  }
  const ordered = {}
  Object.keys(payload).sort().forEach((key) => {
    ordered[key] = payload[key]
  })
  return ordered
}

function verifyServerEndpoint(endpoint, secret) {
  if (!endpoint || typeof endpoint !== 'object' || !secret || !endpoint.signature) {
    return false
  }
  const expected = crypto
    .createHmac('sha256', String(secret))
    .update(JSON.stringify(canonicalPayload(endpoint)))
    .digest('hex')
  const actual = String(endpoint.signature)
  if (expected.length !== actual.length) return false
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(actual))
}

module.exports = {
  canonicalPayload,
  verifyServerEndpoint
}

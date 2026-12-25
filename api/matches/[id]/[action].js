'use strict';

// Handle nested match actions such as /api/matches/demo/balls and /chat.
const { server } = require('../../../server');

module.exports = function handler(req, res) {
  server.emit('request', req, res);
};

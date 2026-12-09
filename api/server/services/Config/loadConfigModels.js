const { createLoadConfigModels, createGetUserGroupIds, fetchModels } = require('@librechat/api');
const { getAppConfig } = require('./app');
const db = require('~/models');

const loadConfigModels = createLoadConfigModels({
  getAppConfig,
  getUserKeyValues: db.getUserKeyValues,
  getUserGroupIds: createGetUserGroupIds({ getUserGroups: db.getUserGroups }),
  fetchModels,
});

module.exports = loadConfigModels;

const { createGetUserGroupIds, createLoadConfigModels, fetchModels } = require('@librechat/api');
const { getAppConfig } = require('./app');
const db = require('~/models');

const loadConfigModels = createLoadConfigModels({
  getAppConfig,
  getUserKeyValues: db.getUserKeyValues,
  getGovernanceGroupIds: createGetUserGroupIds({ getUserGroups: db.getUserGroups }),
  fetchModels,
});

module.exports = loadConfigModels;

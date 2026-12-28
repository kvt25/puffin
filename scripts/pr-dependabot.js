'use strict';

// Dependabot PRs stay exempt after a human updates the branch. GITHUB_ACTOR
// becomes that human; the PR author stays dependabot[bot].

const fs = require('fs');

function readEventAuthor(env) {
  const eventPath = env.GITHUB_EVENT_PATH;
  if (!eventPath) return '';
  try {
    const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
    const login = event && event.pull_request && event.pull_request.user && event.pull_request.user.login;
    return typeof login === 'string' ? login : '';
  } catch {
    return '';
  }
}

function prAuthor(env = process.env) {
  return env.PR_AUTHOR || readEventAuthor(env) || env.GITHUB_ACTOR || env.PR_ACTOR || '';
}

function isDependabotExempt(env = process.env) {
  return prAuthor(env) === 'dependabot[bot]';
}

module.exports = { prAuthor, isDependabotExempt };

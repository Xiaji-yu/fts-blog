'use strict';
/**
 * Server-side session unlock state for private posts.
 * Unlocks are sliding 15-minute windows stored in express-session.
 */
const UNLOCK_TTL_MS = 15 * 60 * 1000;

function sessionOf(req) {
  return req && req.session ? req.session : null;
}

function cleanup(session, now) {
  if (!session) return;
  if (session.privateMasterUntil !== undefined && session.privateMasterUntil <= now) {
    delete session.privateMasterUntil;
  }
  if (session.privateUnlocks && typeof session.privateUnlocks === 'object') {
    for (const key of Object.keys(session.privateUnlocks)) {
      if (!(session.privateUnlocks[key] > now)) delete session.privateUnlocks[key];
    }
  }
}

function isMasterUnlocked(req, now = Date.now()) {
  const session = sessionOf(req);
  return Boolean(session && typeof session.privateMasterUntil === 'number' && session.privateMasterUntil > now);
}

function isPostUnlocked(req, postId, now = Date.now()) {
  const session = sessionOf(req);
  if (!session || !session.privateUnlocks) return false;
  const until = session.privateUnlocks[String(postId)];
  return typeof until === 'number' && until > now;
}

function isArticleUnlocked(req, postId, now = Date.now()) {
  return isMasterUnlocked(req, now) || isPostUnlocked(req, postId, now);
}

function grantPostUnlock(req, postId, now = Date.now()) {
  const session = sessionOf(req);
  if (!session) return false;
  if (!session.privateUnlocks || typeof session.privateUnlocks !== 'object') {
    session.privateUnlocks = {};
  }
  cleanup(session, now);
  session.privateUnlocks[String(postId)] = now + UNLOCK_TTL_MS;
  return true;
}

function grantMasterUnlock(req, now = Date.now()) {
  const session = sessionOf(req);
  if (!session) return false;
  session.privateMasterUntil = now + UNLOCK_TTL_MS;
  return true;
}

/**
 * Returns true when the session can view the article, extending whichever
 * unlock granted access (master or per-post) by another 15 minutes.
 */
function refreshArticleAccess(req, postId, now = Date.now()) {
  const session = sessionOf(req);
  if (!session) return false;
  if (isMasterUnlocked(req, now)) {
    session.privateMasterUntil = now + UNLOCK_TTL_MS;
    cleanup(session, now);
    return true;
  }
  if (isPostUnlocked(req, postId, now)) {
    session.privateUnlocks[String(postId)] = now + UNLOCK_TTL_MS;
    cleanup(session, now);
    return true;
  }
  cleanup(session, now);
  return false;
}

module.exports = {
  UNLOCK_TTL_MS,
  isMasterUnlocked,
  isPostUnlocked,
  isArticleUnlocked,
  grantPostUnlock,
  grantMasterUnlock,
  refreshArticleAccess
};

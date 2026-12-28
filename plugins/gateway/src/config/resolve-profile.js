import { resolvePerson } from "./resolve-person.js";

function lookupWorkspaceGroup(config, workspace, personId) {
  const wsAcl = config?.acl?.workspaces?.[workspace];
  if (!wsAcl) return null;
  if (personId && wsAcl.members && wsAcl.members[personId]) {
    return { group: wsAcl.members[personId], source: "explicit" };
  }
  if (wsAcl.default_group) {
    return { group: wsAcl.default_group, source: "default" };
  }
  return null;
}

export function resolveSlackUserProfile(config, userInfo, { workspace } = {}) {
  const match = resolvePerson(config, userInfo, { workspace });

  if (match?.isAdmin) {
    return {
      permissionLevel: "admin",
      profileName: "admin",
      reason: "id_match",
      personId: match.personId,
    };
  }

  if (match) {
    const reason = match.matchedBy?.includes("email") ? "email_match" : "id_match";
    // Explicit workspace membership is keyed by personId, which an email match
    // also resolves — but emails are spoofable profile fields, so never hand a
    // (possibly privileged) named group to an email-only match. Defaults still
    // apply (pass null so default_group stays reachable for email matches).
    const wsGroup = lookupWorkspaceGroup(
      config,
      workspace,
      match.matchedBy?.includes("email") ? null : match.personId,
    );
    if (wsGroup) {
      return {
        permissionLevel: wsGroup.group,
        profileName: wsGroup.group,
        reason: wsGroup.source === "explicit" ? `${reason}+ws_group` : reason,
        personId: match.personId,
      };
    }
    return {
      permissionLevel: "chat",
      profileName: "chat",
      reason,
      personId: match.personId,
    };
  }

  const byEmail = config.people?.slack_users?.by_email || {};
  if (userInfo?.email) {
    const profileName = byEmail[userInfo.email.toLowerCase()];
    if (profileName) {
      return { permissionLevel: "chat", profileName, reason: "email_match", personId: null };
    }
  }

  const wsDefault = lookupWorkspaceGroup(config, workspace, null);
  if (wsDefault) {
    return {
      permissionLevel: wsDefault.group,
      profileName: wsDefault.group,
      reason: "default",
      personId: null,
    };
  }

  return { permissionLevel: "chat", profileName: "chat", reason: "default", personId: null };
}

export function getProfileDefinition(config, profileName) {
  if (profileName === "admin") {
    return config.profiles?.defaults?.admin || null;
  }
  if (profileName === "chat") {
    return config.profiles?.defaults?.chat || null;
  }
  return config.profiles?.named?.[profileName] || config.profiles?.defaults?.chat || null;
}

/**
 * Resolve a Discord user's permission level + profile.
 *
 * Discord user ids are global and immutable, so identity is far simpler than
 * Slack: there is no email. `adminId` is the config-level DISCORD_ADMIN_ID
 * shortcut (matches the legacy service). `people.*` entries map ids under
 * `discord_ids` keyed by the global scope "global" (ids are not per-guild).
 * `workspace` is the guild id (or "dm") and is used only for ACL group lookup.
 */
export function resolveDiscordUserProfile(config, userInfo, { workspace, adminId } = {}) {
  if (adminId && userInfo?.id && String(userInfo.id) === String(adminId)) {
    return { permissionLevel: "admin", profileName: "admin", reason: "id_match", personId: null };
  }

  const match = resolvePerson(config, userInfo, { workspace: "global", platform: "discord" })
    || (workspace ? resolvePerson(config, userInfo, { workspace, platform: "discord" }) : null);

  if (match?.isAdmin) {
    return { permissionLevel: "admin", profileName: "admin", reason: "id_match", personId: match.personId };
  }
  if (match) {
    // Same rule as Slack: explicit membership is keyed by personId, which an
    // email match also resolves — never hand it to a spoofable email match.
    // Defaults still apply (pass null so default_group stays reachable).
    const wsGroup = lookupWorkspaceGroup(
      config,
      workspace,
      match.matchedBy?.includes("email") ? null : match.personId,
    );
    if (wsGroup) {
      return {
        permissionLevel: wsGroup.group,
        profileName: wsGroup.group,
        reason: wsGroup.source === "explicit" ? "id_match+ws_group" : "id_match",
        personId: match.personId,
      };
    }
    return { permissionLevel: "chat", profileName: "chat", reason: "id_match", personId: match.personId };
  }

  const wsDefault = lookupWorkspaceGroup(config, workspace, null);
  if (wsDefault) {
    return { permissionLevel: wsDefault.group, profileName: wsDefault.group, reason: "default", personId: null };
  }
  return { permissionLevel: "chat", profileName: "chat", reason: "default", personId: null };
}

/**
 * Resolve an Ember user's permission level + profile. Ember sends a stable
 * user id and a display name, never an email, so only an id bound under
 * `people.<id>.ember_ids.<workspace>` identifies anyone; the name is never
 * trusted. Unbound users get the workspace default group, like an unverified
 * Slack user.
 */
export function resolveEmberUserProfile(config, userInfo, { workspace } = {}) {
  const match = userInfo?.id ? resolvePerson(config, { id: String(userInfo.id) }, { workspace, platform: "ember" }) : null;
  if (match?.isAdmin) {
    return { permissionLevel: "admin", profileName: "admin", reason: "id_match", personId: match.personId };
  }
  if (match) {
    const wsGroup = lookupWorkspaceGroup(config, workspace, match.personId);
    if (wsGroup) {
      return {
        permissionLevel: wsGroup.group,
        profileName: wsGroup.group,
        reason: wsGroup.source === "explicit" ? "id_match+ws_group" : "id_match",
        personId: match.personId,
      };
    }
    return { permissionLevel: "chat", profileName: "chat", reason: "id_match", personId: match.personId };
  }
  // Ember ids can't be changed by their owner (emails can, unverified), so a direct id → profile map is safe.
  const mapped = userInfo?.id ? config.people?.ember_users?.by_id?.[String(userInfo.id)] : null;
  if (mapped) return { permissionLevel: "chat", profileName: mapped, reason: "id_match", personId: null };
  const wsDefault = lookupWorkspaceGroup(config, workspace, null);
  if (wsDefault) {
    return { permissionLevel: wsDefault.group, profileName: wsDefault.group, reason: "default", personId: null };
  }
  return { permissionLevel: "chat", profileName: "chat", reason: "default", personId: null };
}

/**
 * Resolve a walkie peer's permission level + profile by the WALKIE_ID they
 * announce in inbound messages. `userInfo.id` is that announced id; `workspace`
 * is the walkie channel id (not the umbrella workspace_id, since per-channel
 * id maps are how peers register themselves). Mirrors resolveSlackUserProfile.
 */
export function resolveWalkiePeerProfile(config, userInfo, { workspace, walkieWorkspaceId = "walkie-p2p" } = {}) {
  const match = resolvePerson(config, userInfo, { workspace, platform: "walkie" });

  if (match?.isAdmin) {
    return {
      permissionLevel: "admin",
      profileName: "admin",
      reason: "walkie_id_match",
      personId: match.personId,
    };
  }

  if (match) {
    // Explicit membership is keyed by personId, which an email match also
    // resolves — never hand it to a spoofable email match.
    // Defaults still apply (pass null so default_group stays reachable).
    const wsGroup = lookupWorkspaceGroup(
      config,
      walkieWorkspaceId,
      match.matchedBy?.includes("email") ? null : match.personId,
    );
    if (wsGroup) {
      return {
        permissionLevel: wsGroup.group,
        profileName: wsGroup.group,
        reason: wsGroup.source === "explicit" ? "walkie_id_match+ws_group" : "walkie_id_match",
        personId: match.personId,
      };
    }
    return {
      permissionLevel: "chat",
      profileName: "chat",
      reason: "walkie_id_match",
      personId: match.personId,
    };
  }

  const wsDefault = lookupWorkspaceGroup(config, walkieWorkspaceId, null);
  if (wsDefault) {
    return {
      permissionLevel: wsDefault.group,
      profileName: wsDefault.group,
      reason: "default",
      personId: null,
    };
  }

  return { permissionLevel: "chat", profileName: "chat", reason: "default", personId: null };
}

/**
 * Resolve the android channel's caller. The adapter is single-owner: the shared
 * secret is the credential, so identity is the configured `platforms.android.person`
 * (a `people.*` key), admin only if that person record says so. Fail-safe to chat.
 */
export function resolveAndroidProfile(config, { personId = null, workspace = "android" } = {}) {
  const person = personId ? config?.people?.[personId] : null;
  if (person && typeof person === "object" && person.admin) {
    return { permissionLevel: "admin", profileName: "admin", reason: "shared_secret", personId };
  }
  const wsDefault = lookupWorkspaceGroup(config, workspace, person ? personId : null);
  if (wsDefault) {
    return { permissionLevel: wsDefault.group, profileName: wsDefault.group, reason: "shared_secret", personId: person ? personId : null };
  }
  return { permissionLevel: "chat", profileName: "chat", reason: "shared_secret", personId: person ? personId : null };
}

/**
 * Resolve an X (Twitter) user's permission level + profile by immutable numeric
 * user id (`people.<id>.x_ids.global` or `people.<id>.x_ids.<workspace>`).
 * Handles (@username) and display names are mutable, so never trust them for
 * identity or admin elevation.
 */
export function resolveXUserProfile(config, userInfo, { workspace = "x" } = {}) {
  const id = userInfo?.id ? String(userInfo.id) : null;
  const match = id
    ? (resolvePerson(config, { id }, { workspace: "global", platform: "x" })
      || (workspace ? resolvePerson(config, { id }, { workspace, platform: "x" }) : null))
    : null;

  if (match?.isAdmin) {
    return { permissionLevel: "admin", profileName: "admin", reason: "id_match", personId: match.personId };
  }
  if (match) {
    const wsGroup = lookupWorkspaceGroup(config, workspace, match.personId);
    if (wsGroup) {
      return {
        permissionLevel: wsGroup.group,
        profileName: wsGroup.group,
        reason: wsGroup.source === "explicit" ? "id_match+ws_group" : "id_match",
        personId: match.personId,
      };
    }
    return { permissionLevel: "chat", profileName: "chat", reason: "id_match", personId: match.personId };
  }

  const mapped = id ? config.people?.x_users?.by_id?.[id] : null;
  if (mapped) return { permissionLevel: "chat", profileName: mapped, reason: "id_match", personId: null };

  const wsDefault = lookupWorkspaceGroup(config, workspace, null);
  if (wsDefault) {
    return { permissionLevel: wsDefault.group, profileName: wsDefault.group, reason: "default", personId: null };
  }
  return { permissionLevel: "chat", profileName: "chat", reason: "default", personId: null };
}

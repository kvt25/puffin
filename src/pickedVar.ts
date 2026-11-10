// A value saved from the response viewer. The extract rule on the request
// still refreshes it on later sends. This write is what the Variables view shows now.

export interface PickedEnvironmentChoice {
  envId?: string;
  /** Set when the workspace has no environments yet. */
  createName?: string;
  /** Make the chosen environment the active one. */
  activate: boolean;
}

const NAME_RE = /^[\w.$-]+$/;

export function isPickedVarName(name: string): boolean {
  return NAME_RE.test((name || '').trim());
}

/**
 * Active environment receives the value.
 * With none active, the first environment is used and becomes active,
 * so the Variables view has a scope to show.
 * With no environments, the caller creates one named Environment and activates it.
 */
export function resolvePickedEnvironment(
  environments: { id: string }[] | undefined,
  activeId: string | null | undefined
): PickedEnvironmentChoice {
  const list = environments || [];
  if (activeId && list.some(env => env.id === activeId)) {
    return { envId: activeId, activate: false };
  }
  if (list.length) return { envId: list[0].id, activate: true };
  return { createName: 'Environment', activate: true };
}

export interface PickedVarSaveResult {
  scope: 'environment' | 'collection';
  envId?: string;
  collectionId?: string;
  createdEnvironment: boolean;
  activatedEnvironment: boolean;
  secretWrites: { id: string; value: string }[];
}

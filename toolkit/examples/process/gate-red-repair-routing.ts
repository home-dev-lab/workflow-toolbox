// gate-red-repair-routing.ts — the per-role agent options every spawn takes: model, effort and
// agentType pinned from the validated routing, plus a role-scoped label and the phase.

import type { GateRedRepairInput, Role } from './gate-red-repair-lib.js'

export function roleOpts(input: GateRedRepairInput, role: Role, label: string, phase: string) {
  const r = input.routing[role]
  return { label: `gate-red-repair:${role}:${label}`, phase, model: r.model, effort: r.effort, agentType: r.agentType }
}

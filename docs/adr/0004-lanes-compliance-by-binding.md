---
status: accepted
---

# Admin-defined models sit in lanes beside the tiers; compliance comes from binding callers to sealed lanes, not from rules

Admins want routes of their own beyond fast/standard/frontier, the first being "HR work goes only to one provider's model", which is a compliance requirement. We add lanes: named routes beside the tier ladder, each served by the models the admin assigns per dialect, never ranked against tiers. A sealed lane keeps every call its conversations cause inside it (assessor skipped, no sibling, beta or profile failover outside, side-calls such as Codex thread titles included) and refuses a request it cannot serve. The guarantee that a caller's prompts reach no model outside a lane comes only from binding that caller (a member or a service client) to a sealed lane. Admin assessor rules, policy rules and `auto:<lane>` aliases may also send conversations to a lane, but rules judge content and are best effort.

## Considered Options

- **Custom tiers inserted into the ladder (e.g. standard < pro < frontier).** Rejected: an HR model is not stronger or weaker than the others, and the tier order is relied on by caps, upgrades, downgrade guards, sibling choice and savings baselines.
- **Compliance by an admin assessor rule ("HR tasks go to lane hr").** Rejected as the compliance mechanism: the assessor reads the task before it decides and runs on a Bedrock model, a missed match goes to the pool, observe state never moves the request, earlier turns of the session were already served elsewhere, and hard locks can keep a session on its model. Kept as a best-effort way in.

## Consequences

- A lane holds a root session from the turn it enters to the end: its sub-agents and side-calls follow it, and it never returns to the pool. Deleting a sealed lane or unsealing it refuses the sessions still in it rather than send their history to the pool.
- A bound caller cannot leave its lane: a pin to a model outside it is refused, tier hints, aliases and policy rules are ignored, `maxTier` does not apply, and budgets do.
- Lane traffic is reported on its own and left out of tier savings.

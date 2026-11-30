# LLM Auto Router

A router that sits between agent clients and model providers and picks, per request, which model serves a conversation, keeping identity, policy and cost accounting on one path.

## Language

**Provider**:
An upstream that serves inference: one set of endpoints, one way of authenticating, and the models reachable through them. Bedrock is the built-in provider; others are endpoints the deployer brings.
_Avoid_: Backend, upstream (as a noun for the whole thing), vendor

**Dialect**:
The client-facing API shape of a request: Anthropic Messages, OpenAI Chat Completions, or OpenAI Responses. A request keeps its dialect end to end; the router never translates between dialects.
_Avoid_: Protocol, format, API type

**Provider registry**:
The declaration of which providers other than Bedrock exist, how each is reached and authenticated, and which models with which prices each offers. Admins edit it as part of the configuration; a deployment may supply its initial value.
_Avoid_: Provider config, endpoint list

**Egress boundary**:
Where a deployment allows prompts to leave for providers other than Bedrock: hostname patterns or private address ranges, fixed at deploy time. Every provider in the registry must lie inside it.
_Avoid_: Allowlist (alone), egress config

**Family**:
A line of models from one provider whose conversation state may carry over between them. The same model line offered by two providers is two families.
_Avoid_: Vendor, model series

**Sibling**:
Another model of the same tier in the same pool, which a failing conversation moves to on its next call. A sibling may belong to a different provider.
_Avoid_: Fallback, backup model

**Pool**:
The set of models, each with a tier, that may serve requests of one dialect. Models from different providers may share a pool.
_Avoid_: Model list, group

**Tier**:
A rung on the ordered capability ladder fast < standard < frontier. Caps, upgrades and savings baselines compare tiers by this order.
_Avoid_: Level, grade (档位 when it means a Lane)

**Lane**:
A named route an admin defines beside the tier ladder, served by the models the admin assigns to it. A lane is not ranked against tiers or other lanes, so caps and upgrades never move a request into or out of one.
_Avoid_: Custom tier, extra tier

**Sealed lane**:
A lane whose conversations never reach a model outside it, however they entered: every call they cause stays in the lane, and a request the lane cannot serve is refused rather than sent elsewhere. A lane that is not sealed hands its requests back to the pool when it cannot serve them.
_Avoid_: Private lane, compliance lane

**Lane binding**:
The assignment of a caller to a sealed lane: everything that caller sends is served in that lane, whatever it says. The only way to guarantee that a caller's prompts reach no models outside a lane; an admin rule that sends matching conversations to a lane is best effort.
_Avoid_: Lane rule, lane pin

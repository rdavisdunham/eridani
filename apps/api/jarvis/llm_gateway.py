"""Shared cloud LLM HTTP gateway with budget reservation, usage accounting, and tracing."""

import httpx

from . import budget, llm_trace
from .config import get_settings
from .db import session_scope
from .domain import DomainError
from .models import uid

EXTRACTION_MODEL = "gpt-5.6-luna"
_DEFAULT_BUDGET_PREFIX = "memory"
_DEFAULT_PROVIDER_LABEL = "Memory learning"


def _parameters(payload):
    """The request settings worth showing next to a traced call (not the prompt or the output schema)."""
    out = {k: payload[k] for k in ("max_output_tokens", "service_tier", "dimensions") if k in payload}
    if isinstance(payload.get("reasoning"), dict) and payload["reasoning"].get("effort"):
        out["reasoning_effort"] = payload["reasoning"]["effort"]
    schema = ((payload.get("text") or {}).get("format") or {}).get("name")
    if schema:
        out["schema"] = schema
    return out


def _answer(path, data):
    """What a traced call answered: the Responses output text (parsed when it is JSON), or the embedding count."""
    if path == "embeddings":
        return {"vectors": len(data.get("data") or [])}
    texts = [p.get("text") or p.get("refusal") for item in data.get("output") or [] if item.get("type") == "message"
             for p in item.get("content") or [] if p.get("type") in ("output_text", "refusal")]
    text = "".join(t for t in texts if t)
    return llm_trace.readable(text) if text else {"status": data.get("status")}


def provider_request(
    owner,
    path,
    payload,
    model,
    allowance,
    timeout=30,
    *,
    agent=None,
    trace_content=True,
    budget_prefix=_DEFAULT_BUDGET_PREFIX,
    provider_label=_DEFAULT_PROVIDER_LABEL,
):
    """Every attempted cloud call has a budget reservation, including retries. `agent` prices the call
    (model_map.costing); Luna at the Standard tier by default."""
    settings = get_settings()
    if not settings.openai_api_key:
        raise DomainError("INTEGRATION_UNAVAILABLE", f"{provider_label} needs an OpenAI API key.", 503)
    if path != "embeddings":
        payload = {**payload, "service_tier": "default"}
    reservation = f"{budget_prefix}:{uid()}"
    with session_scope() as db:
        budget.reserve(db, owner, reservation, allowance, model, optional=True)
    uncertain = True
    traced = llm_trace.begin(
        model=model,
        owner=owner,
        kind="embedding" if path == "embeddings" else "generation",
        input=payload.get("input") if trace_content else None,
        model_parameters=_parameters(payload),
    )
    try:
        with httpx.Client(timeout=timeout) as client:
            response = client.post(
                "https://api.openai.com/v1/" + path,
                headers={"Authorization": f"Bearer {settings.openai_api_key}"},
                json=payload,
            )
        if response.is_error and response.status_code < 500:
            uncertain = False  # an explicit rejection
        response.raise_for_status()
        data = response.json()
        raw_usage = data.get("usage") or {}
        if path == "embeddings":
            total = raw_usage.get("total_tokens")
            if type(total) is not int or total < 0:
                raise ValueError("Embedding response omitted valid usage")
            usage, cost = raw_usage, total * 0.02 / 1_000_000
        else:
            usage = {
                "prompt_tokens": raw_usage.get("input_tokens"),
                "completion_tokens": raw_usage.get("output_tokens"),
                "prompt_tokens_details": raw_usage.get("input_tokens_details") or {},
            } if path == "responses" else raw_usage
            if any(type(usage.get(k)) is not int or usage[k] < 0 for k in ("prompt_tokens", "completion_tokens")):
                raise ValueError("Extraction response omitted valid usage")
            if agent is None:
                from .agent_models import catalog
                agent = catalog()["luna"]  # Standard, independent of interactive settings.
            usage = agent.usage_record({"usage": usage, "service_tier": data.get("service_tier")})
            cost = agent.usage_cost(usage)
        # A truncated/refused/unusable answer can still have a known provider charge.
        with session_scope() as db:
            budget.record_usage(db, owner, reservation, reservation, model, usage, cost)
        uncertain = False
        traced.done(output=_answer(path, data) if trace_content else None, usage=usage, cost=cost)
        if path == "responses":
            from .responses_adapter import normalize
            if data.get("status") != "completed":
                raise DomainError(
                    "PROVIDER_INCOMPLETE", "Extraction did not finish; no facts were saved.", 503
                )
            refusal = next(
                (p["refusal"] for item in data.get("output", []) if item.get("type") == "message"
                 for p in item.get("content", []) if p.get("type") == "refusal"),
                None,
            )
            data = normalize(data)
            if refusal:
                data["choices"][0]["message"]["refusal"] = refusal
        return data
    except BaseException as error:
        traced.failed(error if trace_content else RuntimeError(type(error).__name__))
        raise
    finally:
        traced.end()
        with session_scope() as db:
            budget.close(db, owner, reservation, uncertain=uncertain)


def extraction_request(
    owner,
    path,
    payload,
    model,
    allowance,
    timeout=45,
    *,
    profile="luna",
    budget_prefix=_DEFAULT_BUDGET_PREFIX,
    provider_label=_DEFAULT_PROVIDER_LABEL,
    request_fn=None,
):
    """Strict structured output on an OpenAI Responses profile: Luna with low reasoning unless the model map
    routes the job to another priced Responses profile (Terra)."""
    from .model_map import PROFILES, costing

    spec, agent = PROFILES.get(profile), costing(profile)
    if path != "chat/completions" or spec is None or agent is None or spec.api != "openai_responses" \
            or model != spec.model:
        raise ValueError("Unsupported extraction request")
    output_format = payload["response_format"]["json_schema"]
    extra = {}
    if budget_prefix != _DEFAULT_BUDGET_PREFIX:
        extra["budget_prefix"] = budget_prefix
    if provider_label != _DEFAULT_PROVIDER_LABEL:
        extra["provider_label"] = provider_label
    return (request_fn or provider_request)(
        owner,
        "responses",
        {
            "model": model,
            "input": payload["messages"],
            "text": {"format": {"type": "json_schema", **output_format}},
            "reasoning": {"effort": spec.reasoning_effort or "low"},
            "max_output_tokens": max(8192, payload["max_completion_tokens"]),
            "store": False,
        },
        model,
        allowance,
        timeout,
        agent=agent,
        **extra,
    )


def anthropic_request(owner, payload, profile, allowance, timeout=45, *, budget_prefix=_DEFAULT_BUDGET_PREFIX):
    """A `chat/completions`-shaped structured request on an Anthropic Messages profile (strict JSON through
    `output_config.format`), answered in the same normalized shape as `provider_request`'s Responses path:
    `choices[0].message.content` / `.refusal`, `finish_reason` ("length" at `max_tokens`) and chat-style `usage`.
    Budget reservation and usage recording match `provider_request`."""
    from .model_map import PROFILES, build, costing, headers, parse

    spec, agent = PROFILES[profile], costing(profile)
    key = get_settings().anthropic_api_key
    if not key:
        raise DomainError("INTEGRATION_UNAVAILABLE", f"{spec.label} needs an Anthropic API key.", 503)
    body = build(spec, payload)
    reservation = f"{budget_prefix}:{uid()}"
    with session_scope() as db:
        budget.reserve(db, owner, reservation, allowance, spec.model, optional=True)
    uncertain = True
    traced = llm_trace.begin(
        model=spec.model,
        owner=owner,
        input=payload.get("messages"),
        model_parameters={"profile": profile, **({"effort": spec.reasoning_effort} if spec.reasoning_effort else {})},
    )
    try:
        with httpx.Client(timeout=timeout) as client:
            response = client.post(spec.endpoint, headers=headers(spec, key), json=body)
        if response.is_error and response.status_code < 500:
            uncertain = False  # an explicit rejection
        response.raise_for_status()
        answer = parse(spec, response.json())
        raw = answer["usage"]
        if any(type(raw.get(k)) is not int or raw[k] < 0 for k in ("input_tokens", "output_tokens")):
            raise ValueError("Extraction response omitted valid usage")
        usage = agent.usage_record({"usage": {
            "prompt_tokens": raw["input_tokens"],
            "completion_tokens": raw["output_tokens"],
            "prompt_tokens_details": {
                "cached_tokens": raw["cached_input_tokens"],
                "cache_write_tokens": raw["cache_write_tokens"],
            },
        }})
        cost = agent.usage_cost(usage)
        with session_scope() as db:
            budget.record_usage(db, owner, reservation, reservation, spec.model, usage, cost)
        uncertain = False
        traced.done(
            output=llm_trace.readable(answer["text"]) if answer["text"] else {"refusal": answer["refusal"]},
            usage=usage,
            cost=cost,
            metadata={"finish": answer["finish"]},
        )
        message = {"role": "assistant", "content": answer["text"], "refusal": answer["refusal"]}
        return {
            "model": spec.model,
            "choices": [{"index": 0, "message": message, "finish_reason": answer["finish"]}],
            "usage": usage,
        }
    except BaseException as error:
        traced.failed(error)
        raise
    finally:
        traced.end()
        with session_scope() as db:
            budget.close(db, owner, reservation, uncertain=uncertain)


def profile_request(
    owner,
    job,
    payload,
    allowance,
    timeout=45,
    *,
    prompt_tokens=0,
    profile=None,
    budget_prefix=_DEFAULT_BUDGET_PREFIX,
    provider_label=_DEFAULT_PROVIDER_LABEL,
    extraction_fn=None,
    anthropic_fn=None,
):
    """extraction_request by job type: the job's model_map route (or an explicit, already-routed `profile`) decides
    the model. Any profile with a configured price (`model_map.costing`) is enabled: OpenAI Responses profiles go
    through extraction_request, Anthropic Messages profiles through anthropic_request; others raise."""
    from .model_map import JOBS, PROFILES, costing, route

    if JOBS[job].path != "extraction":
        raise ValueError(f"{job} is not a structured extraction job")
    chosen = profile or route(job, prompt_tokens).profile
    spec = PROFILES.get(chosen)
    if spec is None or costing(chosen) is None or spec.api not in ("openai_responses", "anthropic_messages") \
            or spec.service_tier != "default":
        raise ValueError(f"Model profile {chosen} is not enabled for production {job} calls")
    prefix_kw = {"budget_prefix": budget_prefix} if budget_prefix != _DEFAULT_BUDGET_PREFIX else {}
    if spec.api == "anthropic_messages":
        return (anthropic_fn or anthropic_request)(owner, payload, chosen, allowance, timeout, **prefix_kw)
    extra = {**prefix_kw}
    if provider_label != _DEFAULT_PROVIDER_LABEL:
        extra["provider_label"] = provider_label
    if chosen == "luna":
        return (extraction_fn or extraction_request)(
            owner, "chat/completions", payload, EXTRACTION_MODEL, allowance, timeout, **extra
        )
    return (extraction_fn or extraction_request)(
        owner, "chat/completions", payload, spec.model, allowance, timeout, profile=chosen, **extra
    )

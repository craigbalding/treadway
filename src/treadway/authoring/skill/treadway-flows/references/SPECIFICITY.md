# Specific choices and independent readback

Read this when mapping selects, autocomplete, radios, declarations or terminal actions.
These fictional examples describe reusable failure patterns, not a real organisation
or application. They are guidance for adapter authoring, not application bindings.

## Discovery text is not a selection contract

A substring is useful for discovering candidates. Selecting the first candidate is
unsafe when the task intends a particular record. For example:

```js
options.find(o => o.textContent.includes("Registered"))
```

can select either "Registered — active" or "Registered — provisional". Similarly,
search text "University" does not specify "Northbridge University" rather than
"Westhaven University". Keep query, intended exact label and observed option ID
separate. Scope the opened list to the originating control. Establish one intended
usable option, recheck it at dispatch, choose once, and read the actual selected ID.
An exact label alone is insufficient when labels repeat. Use the application's
observed identity and relevant context; if intent is unresolved, stop and report
candidates. Do not silently choose the first item, broaden text or substitute an ID.

Matching strategy should follow the task: tolerant text search may be appropriate
for discovery, while consequential selection needs an unambiguous identity. Do not
turn exact wording into a universal rule for unrelated searches.

## Declarations and radios express individual intent

A flag such as `checkAllDeclarations: true`, or a built-in collection of phrases
such as "if appointed", can affirm a statement the caller did not intend. A new
checkbox or similarly worded statement can change what that flag does.

Bind the intended statement and desired checked state explicitly, for example:
"I confirm my availability for the stated dates" = true. Identify the exact
concrete control, establish uniqueness within its relevant question/form, and
verify its checked state. An optional consent stays separate. If a new required
statement appears, report the missing intent rather than automatically accepting
it. For radios, bind both the question and intended answer: "Yes" alone is not a
resource or question identity.

## A button label and save response are not persisted state

`buttons.find(b => b.textContent === "Save")` can still choose the wrong form's
button. Bind the relevant form/resource and one visible enabled action immediately
before its single dispatch. Use shared Treadway mechanics; keep the application's
scope, selectors and identity mapping in its private adapter.

Source fresh readback expectations from the caller's intended values, not the save
response. A displayed autocomplete query or selected label does not prove the
stored record ID. Preserve intended label/ID, observed selected value, action
receipt and fresh persisted value separately. A missing readback or interrupted
save leaves the effect unresolved; do not automatically resubmit it.

Focused passive contract checks should cover duplicate labels, a stale option list,
wrong selected IDs, ambiguous question/action controls, an unexpected declaration,
and failed readback stopping later actions. A code upgrade or passing mock check
does not establish live application acceptance. Follow the operator's execution
limits; when flow execution is prohibited, use static and mocked helper checks.

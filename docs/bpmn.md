# Supported BPMN subset

WorkflowArchitect reads and writes a restricted subset of BPMN 2.0. The rule is simple: **executable behaviour is never guessed**. Anything the importer cannot represent exactly is reported with its line number, and the file is refused or the item is skipped with a warning.

## Elements

| BPMN | WorkflowArchitect | Notes |
| --- | --- | --- |
| `startEvent`, `endEvent` | start, end | none events only; any `*EventDefinition` is refused (`unsupported_event`) |
| `userTask` | human task | role, form fields and output variables come from `wa:` extension metadata |
| `task` with `<wa:node kind="assignment">` | assignment | a plain `task` with no metadata is refused (`missing_metadata`) |
| `task` with `<wa:node kind="delay">` | delay timer | |
| `exclusiveGateway` | XOR split or join | `default` flow becomes the default edge; direction comes from `gatewayDirection` or the edge counts |
| `parallelGateway` | AND split or join | |
| `sequenceFlow` | edge | `conditionExpression` needs `wa:` guard metadata, or the condition mapping option |
| `laneSet` / `lane` | lanes | nested lanes are flattened with a warning |
| `bpmndi` shapes | layout | shapes that are missing get an automatic layout with a warning |

Anything else inside the process (service tasks, sub-processes, boundary events, message flows) is refused with `unsupported_element`. Elements from other namespaces are ignored with a warning.

## Options

- **Map condition text** (`--map-conditions`, `mapConditionText`): parse plain `conditionExpression` text such as `amount > 1000` with the guard parser. Each mapped condition is reported as `condition_mapped` so a person checks it before publishing.
- **Infer pairs** (on by default, `inferPairs`): when a file does not say which join closes which split, pair them from the graph structure and report `pair_inferred`.
- **Dry run** (`dryRun`): return the full report and a preview without saving anything.

## Diagnostics

| Code | Severity | Meaning |
| --- | --- | --- |
| `xml_doctype`, `xml_entity` | error | DOCTYPE or ENTITY declaration; refused before anything else is read |
| `xml_too_large`, `xml_too_deep`, `xml_too_many` | error | size, depth, element or attribute limit |
| `not_bpmn`, `process_count` | error | not a BPMN definitions document, or not exactly one process |
| `unsupported_element`, `unsupported_event` | error | outside the subset |
| `missing_metadata`, `kind_mismatch` | error | a task whose behaviour is not stated |
| `unmapped_condition` | error | condition text without metadata and without the mapping option |
| `bad_guard`, `bad_assignment`, `bad_variable`, `bad_default`, `bad_id`, `duplicate_id`, `dangling_flow` | error | malformed content |
| `condition_mapped`, `pair_inferred`, `auto_layout`, `nested_lanes` | warning | an assumption to confirm in the designer |
| `ignored_element`, `ignored_attribute` | warning | dropped because it has no meaning here |

After import the model goes through the normal compiler, so every compiler diagnostic also applies.

## Round trip

Export writes the same subset with `wa:` extension elements in the namespace `urn:ariovistas:workflowarchitect:bpmn-extension:1`. Exporting a published version and importing it again gives an identical semantic digest; the demo and the tests check this for all four templates.

## Samples

`samples/bpmn/` holds the four templates as BPMN, a partner file that needs condition mapping (`partner-expense-claim.bpmn`) and a file with an entity declaration that must be refused (`unsafe-entity.bpmn`).

# Issue #181 acceptance — unit-007

- Fixture: issue-181-parity-v1
- Base revision: 763ae0bc71169f51ede7b4dc601c303fb6bade43
- Cutover: accepted

## Parity

- Ordered IDs and paired nonempty cosine bound: accepted
- Maximum derived-BLOB cosine drift: 9.536742839877377e-9
- Retrieval rules: per-model query vectors and model fallback; dimension guards and empty-vector skipping; read-time dedupe; round grouping; row/round limits; deterministic similarity and row tie-breaks

## Migration verification

- Passed: true
- Retention: true
- Dimensions: true
- Metadata and import markers: true
- Empty and malformed handling: true
- Retrieval: {"checked":true,"orderedIdsEqual":true,"maxCosineDrift":0}

## Q4-B

- Admission: {"kind":"admission","baseScore":0.29999549999999997,"derivedScore":0.3000045,"cosineDrift":0.000009000000000036756,"baseOutcome":"rejected","derivedOutcome":"selected","difference":"admission changed","accepted":true}
- Budget: {"kind":"budget","baseScore":0.4749955,"derivedScore":0.4750045,"cosineDrift":0.000008999999999981245,"baseOutcome":199,"derivedOutcome":200,"difference":"budget changed","accepted":true}

## Failure atomicity

- passed: malformed nonempty vector rolled back byte-identically
- passed: forced update failure left no schema or row changes
- passed: concurrent commit preserved and expansion retried current state

## Frozen golden eval

- Selection/budget differences: 0
- Baseline metrics: {"hit_at_5":1,"recall_at_5":1,"mrr":1}
- Derived metrics: {"hit_at_5":1,"recall_at_5":1,"mrr":1}

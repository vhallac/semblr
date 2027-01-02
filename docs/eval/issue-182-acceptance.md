# Issue #182 acceptance — unit-010

- Fixture: issue-182-parity-v1
- Base revision: 198483ffc697ad99ddc0124f671d3db196b65b1a
- Cutover: accepted
- Live apply approved/attempted: false/false

## Named matrices

### 181-legacy

- Accepted: true
- Row/round/full-row/cosine: true/true/true/true
- Counts (rows/rounds/full-rows/admitted-cosines): 10/7/11/10
- Checks: {"rowLimit":true,"roundLimit":true,"scope":true,"dedupe":true,"grouping":true,"tieBreak":true,"emptySkipped":true,"modelFilter":true,"beyondTopK":true}
### 182-derived

- Accepted: true
- Row/round/full-row/cosine: true/true/true/true
- Counts (rows/rounds/full-rows/admitted-cosines): 10/7/11/10
- Checks: {"rowLimit":true,"roundLimit":true,"scope":true,"dedupe":true,"grouping":true,"tieBreak":true,"emptySkipped":true,"modelFilter":true,"beyondTopK":true}
### mixed-own

- Accepted: true
- Row/round/full-row/cosine: true/true/true/true
- Counts (rows/rounds/full-rows/admitted-cosines): 10/7/11/10
- Checks: {"rowLimit":true,"roundLimit":true,"scope":true,"dedupe":true,"grouping":true,"tieBreak":true,"emptySkipped":true,"modelFilter":true,"beyondTopK":true}
### mixed-foreign

- Accepted: true
- Row/round/full-row/cosine: true/true/true/true
- Counts (rows/rounds/full-rows/admitted-cosines): 10/7/11/10
- Checks: {"rowLimit":true,"roundLimit":true,"scope":true,"dedupe":true,"grouping":true,"tieBreak":true,"emptySkipped":true,"modelFilter":true,"beyondTopK":true}
### cross-revision

- Accepted: true
- Row/round/full-row/cosine: true/true/true/true
- Counts (rows/rounds/full-rows/admitted-cosines): 10/7/11/10
- Checks: {"rowLimit":true,"roundLimit":true,"scope":true,"dedupe":true,"grouping":true,"tieBreak":true,"emptySkipped":true,"modelFilter":true,"beyondTopK":true}

## Q4-B

- 181-legacy admission: {"kind":"admission","baseScore":0.29999549999999997,"derivedScore":0.3000045,"cosineDrift":0.000009000000000036756,"baseOutcome":"rejected","derivedOutcome":"selected","difference":"admission changed","accepted":true,"expectedBaseOutcome":"rejected","expectedDerivedOutcome":"selected","expectationMatch":true,"errors":[]}
- 181-legacy budget: {"kind":"budget","baseScore":0.4749955,"derivedScore":0.4750045,"cosineDrift":0.000008999999999981245,"baseOutcome":199,"derivedOutcome":200,"difference":"budget changed","accepted":true,"expectedBaseOutcome":199,"expectedDerivedOutcome":200,"expectationMatch":true,"errors":[]}
- 182-derived admission: {"kind":"admission","baseScore":0.29999549999999997,"derivedScore":0.3000045,"cosineDrift":0.000009000000000036756,"baseOutcome":"rejected","derivedOutcome":"selected","difference":"admission changed","accepted":true,"expectedBaseOutcome":"rejected","expectedDerivedOutcome":"selected","expectationMatch":true,"errors":[]}
- 182-derived budget: {"kind":"budget","baseScore":0.4749955,"derivedScore":0.4750045,"cosineDrift":0.000008999999999981245,"baseOutcome":199,"derivedOutcome":200,"difference":"budget changed","accepted":true,"expectedBaseOutcome":199,"expectedDerivedOutcome":200,"expectationMatch":true,"errors":[]}
- mixed-own admission: {"kind":"admission","baseScore":0.29999549999999997,"derivedScore":0.3000045,"cosineDrift":0.000009000000000036756,"baseOutcome":"rejected","derivedOutcome":"selected","difference":"admission changed","accepted":true,"expectedBaseOutcome":"rejected","expectedDerivedOutcome":"selected","expectationMatch":true,"errors":[]}
- mixed-own budget: {"kind":"budget","baseScore":0.4749955,"derivedScore":0.4750045,"cosineDrift":0.000008999999999981245,"baseOutcome":199,"derivedOutcome":200,"difference":"budget changed","accepted":true,"expectedBaseOutcome":199,"expectedDerivedOutcome":200,"expectationMatch":true,"errors":[]}
- mixed-foreign admission: {"kind":"admission","baseScore":0.29999549999999997,"derivedScore":0.3000045,"cosineDrift":0.000009000000000036756,"baseOutcome":"rejected","derivedOutcome":"selected","difference":"admission changed","accepted":true,"expectedBaseOutcome":"rejected","expectedDerivedOutcome":"selected","expectationMatch":true,"errors":[]}
- mixed-foreign budget: {"kind":"budget","baseScore":0.4749955,"derivedScore":0.4750045,"cosineDrift":0.000008999999999981245,"baseOutcome":199,"derivedOutcome":200,"difference":"budget changed","accepted":true,"expectedBaseOutcome":199,"expectedDerivedOutcome":200,"expectationMatch":true,"errors":[]}
- cross-revision admission: {"kind":"admission","baseScore":0.29999549999999997,"derivedScore":0.3000045,"cosineDrift":0.000009000000000036756,"baseOutcome":"rejected","derivedOutcome":"selected","difference":"admission changed","accepted":true,"expectedBaseOutcome":"rejected","expectedDerivedOutcome":"selected","expectationMatch":true,"errors":[]}
- cross-revision budget: {"kind":"budget","baseScore":0.4749955,"derivedScore":0.4750045,"cosineDrift":0.000008999999999981245,"baseOutcome":199,"derivedOutcome":200,"difference":"budget changed","accepted":true,"expectedBaseOutcome":199,"expectedDerivedOutcome":200,"expectationMatch":true,"errors":[]}

## Failure atomicity

- passed: malformed nonempty vector rolled back byte-identically
- passed: missing derived value blocked the required read without fallback
- passed: malformed derived value blocked the required read without fallback
- passed: forced update failure left no schema or row changes
- passed: concurrent commit preserved and expansion retried current state
- passed: backup copy failure aborted without live changes

## Rollback media

- Accepted: true
- passed: JSON-only rollback media restored with verified original rows
- passed: failed verification discarded the derivative and blocked live apply
- passed: writers stayed stopped; damaged media was rejected and a consistent backup restored current original values
- passed: current dual-written original values survived rollback rehearsal

## Frozen golden eval

- Corpus hash (decision 029): cf63fd19d149f42bb31bff33533505637b1210d661f302ce9e78c56a6b8e86df
- Labels snapshot hash: cf63fd19d149f42bb31bff33533505637b1210d661f302ce9e78c56a6b8e86df
- Selection/budget differences: 0
- Baseline: [{"query":"query.json","selection":["a.json","b.json"],"budget":10240}]
- Derived: [{"query":"query.json","selection":["a.json","b.json"],"budget":10240}]
- Baseline metrics: {"hit_at_5":1,"recall_at_5":1,"mrr":1}
- Derived metrics: {"hit_at_5":1,"recall_at_5":1,"mrr":1}

# Phase 2: more export formats

Scope from `docs/planning/implementation-roadmap.md`: GraphML, GEXF, DOT, Mermaid, RDF/Turtle, JSON-LD, GraphSON, diagram views, layer rules. The user asked for no questions and a push after each big change; the choices below are the recommendations, recorded in `docs/decisions.md` (7).

## Design (shared)
- Every adapter is one file in `src/export/`, registered in `src/export/index.ts`, with the four contract methods. Each refuses a graph with errors before writing (`invalid-graph`) and reports what the format cannot hold.
- Full-graph formats (GraphML, GEXF, Turtle, JSON-LD, GraphSON) keep every entity, every relationship and its provenance. Unresolved references are not exported (no target); the count is reported.
- Diagram formats (DOT, Mermaid) are a view, not the graph: files and external modules, with symbol edges lifted onto their files, type-only edges dashed, files in a runtime cycle highlighted. They say so in their loss notes.
- Ids in XML and diagram formats are `n_` plus 16 hex of sha256(entity id), with a collision check; the real id is a data field. This keeps ids valid for each grammar whatever the scanned names contain.
- Text that XML cannot hold (control characters, lone surrogates) is replaced with U+FFFD and counted in the loss notes.
- Dev-only dependencies for test parsers: `@xmldom/xmldom` (XML), `@viz-js/viz` (Graphviz), `jsonld`, `n3` (already present), `mermaid` if it can parse in Node, else a documented strict checker.

## Tasks
- [x] 15. GraphML and GEXF 1.3. Files: `src/export/xml.ts` (escape, sanitize), `src/export/graphml.ts`, `src/export/gexf.ts`, tests. Test: parsed by xmldom; node and edge counts, every edge endpoint exists, keys declared, hostile text round-trips (minus replaced characters), same bytes on re-export.
  Done: 12 tests (xmldom parse, hostile text, determinism, refusals); mutation check red; real run on this repo parsed 646 nodes and 1,219 edges in both files with no parser messages. Not run: Gephi or yEd import.
- [x] 16. DOT and Mermaid file-dependency views. Files: `src/export/view.ts` (lifting, cycle marks), `dot.ts`, `mermaid.ts`. Test: DOT parsed and laid out by Graphviz; Mermaid parsed; hostile labels cannot add nodes or edges; cycle files marked.
  Done: 10 tests (Graphviz layout via @viz-js/viz, Mermaid parse plus a strict line grammar because Mermaid's public API returns no AST, hostile labels, cycles, determinism); 4 mutation checks red; real run on this repo: Graphviz laid out 122 files and 277 edges, Mermaid parsed. Not run: rendering the Mermaid diagram.
- [x] 17. RDF/Turtle and JSON-LD from one triple model (`src/export/rdf.ts`). Test: n3 parses Turtle; jsonld expands JSON-LD to quads; both give the same triple set; literals round-trip.
  Done: 9 tests (n3 parses the Turtle into hand-written triples; the jsonld processor expands the JSON-LD into the same set); 4 mutation checks red; real run on this repo: both files give 21,908 triples and the sets are equal. Not run: loading into a triple store.
- [x] 18. GraphSON 3.0 (adjacency-list lines). Test: typed values, outE/inE consistent with the graph. Not loaded into TinkerPop.
  Done: 7 tests (typed Int64 and Double values, outE and inE agree on id and ends, hostile text, determinism); 4 mutation checks red; real run on this repo: 720 vertices, 1,391 outgoing and 1,391 incoming edges. Entity and relationship ids are used as element ids unchanged (JSON needs no hashing), which differs from the plan's kg_id property. Not run: loading into TinkerPop.
- [x] 19. CLI registration, docs (usage, validation, README), decision 7, CI unchanged.
  Done: formats register through ADAPTERS and the CLI lists them; usage, validation and README updated, with the not-verified list extended.
- [x] 20. Layer rules: `kg analyze layers` with rules from `kg.config.json` (`layers: [{name, paths:[globs]}]`, each layer may import only the ones listed in `allow`); exit 2 on violations.
  Done: `src/layers.ts` (parse and check), `kg analyze layers`, config passthrough, 21 tests including 4 CLI tests; 5 mutation checks red; real run on this repo found 7 true violations, confirmed with grep. Violations are reported per relationship, so one file pair with two edges is two lines.

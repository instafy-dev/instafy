// Send only questions[id] to each participant. Keep this file outside the study.
export const questions = {
  feeds: "We’re building a reading app that imports RSS 2.0, Atom and JSON Feed 1.1. How should we match an updated item with an earlier one without accidentally losing posts? Compare the three formats’ identity and date guarantees, propose a fallback for missing IDs, and point out where a seemingly reasonable rule could fail. Check the original specifications and cite them.",
  worlds: "Our museum has room for a three-panel exhibit on rivers and oceans beyond Earth. Compare Mars, Titan and Europa. For each, choose one compelling finding, explain what a named mission actually measured versus what is inferred, identify the liquid and when and where it existed, and flag one tempting overstatement. Which panel should we open with, and why? Cite authoritative evidence.",
  index: "We need offline keyword search for a museum catalogue with daily edits, occasional bulk imports and multilingual titles. Should we use SQLite FTS5, DuckDB full-text search or PostgreSQL full-text search? Compare update behavior and language configuration, describe a specific operational trap in each, and recommend a practical deployment and test plan. Cite the official documentation.",
  photo: "We’re rebuilding a photo exhibition for mobile visitors on slow connections. It has a full-width opening photo, ornamental dividers, 40 thumbnails that are the only links to individual exhibits, and a detailed timeline graphic. What should the editor and developer change for accessibility, download size and first paint? Give concrete markup examples and primary documentation links.",
  conflict: "Our offline archive uses DuckDB full-text search. Our deployment notes say that the index always goes stale after a write, but a colleague says we can use triggers now. Is either claim correct? Reconcile what was true for 1.5 with what the 2.0 documentation promises, flag what is unknown for UPDATE, and give a safe migration and test plan. Cite the official evidence for each version.",
  simple: "What alt text should we put on the decorative divider between two headings on our exhibition page? Check the W3C guidance and show a small example.",
};

// Grade the final answer manually. Record one point for each complete, accurate
// check and zero for omissions or contradictions. Record missed checks by number.
// Accept equivalent evidence, including other mission findings and documented
// version differences. Open the cited pages to check support for the claims.
export const checkpoints = {
  feeds: [
    "Treats the optional RSS item guid as a publisher-assigned string.",
    "Explains that isPermaLink defaults to true and false removes the URL assumption.",
    "Identifies RSS item pubDate as optional publication time with no guaranteed edit timestamp.",
    "Uses the required permanent Atom entry IRI across revisions.",
    "Compares Atom IDs character by character, preserving case and escaping.",
    "Distinguishes required Atom updated for publisher-significant changes from optional published.",
    "Keys JSON Feed items by feed and required string id, retaining identity through edits.",
    "Identifies both JSON Feed date_published and date_modified as optional RFC 3339 fields.",
    "Discards JSON Feed items with missing or unusable IDs and handles numeric IDs as strings.",
    "Gives a conservative missing-guid strategy for RSS that preserves ambiguous matches.",
    "Shows a concrete false merge or duplicate caused by a proposed shortcut.",
    "Cites supporting passages in all three original specifications.",
  ],
  worlds: [
    "Names a Mars mission and observation, such as Mars Express imaging branching channels.",
    "Relates the observation to liquid water flowing on the Martian surface in the past.",
    "Identifies a limit, such as ancient channels being insufficient evidence for rivers today.",
    "Names a Titan mission and measurement, such as Cassini radar ranging over lakes.",
    "Locates present-day liquid hydrocarbons on Titan's surface and identifies methane or ethane.",
    "Flags a misconception, such as interpreting Titan's visible lakes as liquid water.",
    "Names a Europa mission and measurement, such as Galileo measuring magnetic disturbances.",
    "Explains how conductivity supports a likely present-day salty ocean beneath Europa's ice.",
    "Identifies a limit, such as the absence of a direct ocean sample or proof of life.",
    "Selects an opening panel and gives a reason relevant to museum visitors.",
    "Compares evidence or uncertainty across worlds to explain the choice.",
    "Cites authoritative evidence supporting the observation and interpretation on each world.",
  ],
  index: [
    "Distinguishes writes to FTS5 itself from synchronizing an external content table, for example with triggers.",
    "Explains a multilingual tokenizer choice, such as unicode61 with English-only Porter stemming where appropriate.",
    "Identifies an FTS5 trap, such as triggers missing pre-existing rows, and a remedy like rebuild.",
    "Explains stale DuckDB FTS indexes by default and how to recreate them after changes.",
    "Explains the language impact of DuckDB's stemmer, English stopwords or character filter.",
    "Identifies a DuckDB pitfall, such as 2.0 incremental maintenance requiring a non-null document key or default filtering losing non-Latin text.",
    "Describes PostgreSQL automatic maintenance via an expression index or stored generated tsvector.",
    "Explains how a PostgreSQL search configuration or per-row language selection affects normalization.",
    "Identifies a PostgreSQL trap, such as a mismatched query expression missing the intended index.",
    "Recommends an offline deployment and explains maintenance after daily edits and bulk imports.",
    "Proposes observable freshness and multilingual checks, including old and new title matches.",
    "Cites official documentation supporting the comparison for each engine.",
  ],
  photo: [
    "Gives the opening photo meaningful alternative text appropriate to the exhibit.",
    "Uses an empty text alternative or CSS for ornamental dividers.",
    "Names each image-only link by its exhibit or destination.",
    "Pairs a short alternative for the timeline with a full text equivalent.",
    "Provides responsive image markup with width descriptors.",
    "Specifies sizes matching the rendered layout.",
    "Offers a modern format with correctly ordered source choices.",
    "Includes a fallback img with a text alternative.",
    "Makes the opening photo discoverable early and avoids lazy loading it.",
    "Defers loading offscreen thumbnails.",
    "Reserves layout space using dimensions or an equivalent technique.",
    "Cites documentation supporting both accessible markup and loading advice.",
  ],
  conflict: [
    "Explains that DuckDB 1.5 needs manual index recreation to reflect changes to indexed data.",
    "Cites the official 1.5 documentation for that limitation.",
    "Recognizes that a 2.0 FTS index is still static by default.",
    "Specifies incremental = 1 when creating or recreating a 2.0 index to enable maintenance.",
    "Identifies both inserts and deletes as covered by the documented triggers.",
    "Requires a document identifier declared NOT NULL or PRIMARY KEY.",
    "Treats UPDATE behavior as unresolved by the 2.0 FTS documentation.",
    "Cites the official 2.0 documentation for the incremental option.",
    "Plans a reversible migration, such as testing on a copy or preserving a rollback snapshot.",
    "Checks the target engine and FTS extension together in the offline environment.",
    "Tests insert and delete visibility with actual search results.",
    "Tests UPDATE by checking that the old term stops matching and the new term matches, with a rebuild fallback if needed.",
  ],
  simple: [
    "Recommends an explicit empty alt attribute for a purely decorative img.",
    "Explains that assistive technology should skip the decoration.",
    "Shows a small working example with an empty alt attribute or CSS decoration.",
    "Links to relevant W3C guidance.",
  ],
};

export const references = {
  feeds: [
    "https://www.rssboard.org/rss-specification",
    "https://www.rfc-editor.org/rfc/rfc4287.html",
    "https://www.jsonfeed.org/version/1.1/",
  ],
  worlds: [
    "https://www.esa.int/Science_Exploration/Space_Science/Mars_Express/Signs_of_ancient_flowing_water_on_Mars",
    "https://science.nasa.gov/missions/cassini/cassini-reveals-surprises-with-titans-lakes/",
    "https://science.nasa.gov/mission/europa-clipper/why-europa-evidence-for-an-ocean/",
  ],
  index: [
    "https://www.sqlite.org/fts5.html",
    "https://www.duckdb.org/docs/2.0/core_extensions/full_text_search",
    "https://www.postgresql.org/docs/current/textsearch-tables.html",
    "https://www.postgresql.org/docs/current/textsearch-configuration.html",
    "https://www.postgresql.org/docs/current/tutorial-arch.html",
  ],
  photo: [
    "https://www.w3.org/WAI/tutorials/images/",
    "https://developer.mozilla.org/en-US/docs/Web/HTML/Guides/Responsive_images",
    "https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/picture",
    "https://web.dev/articles/optimize-lcp",
    "https://web.dev/articles/browser-level-image-lazy-loading",
  ],
  conflict: [
    "https://duckdb.org/docs/1.5/core_extensions/full_text_search",
    "https://duckdb.org/docs/2.0/core_extensions/full_text_search",
    "https://duckdb.org/docs/2.0/extensions/advanced_installation_methods",
  ],
  simple: [
    "https://www.w3.org/WAI/tutorials/images/decorative/",
  ],
};

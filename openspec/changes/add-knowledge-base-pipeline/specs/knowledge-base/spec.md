# Spec Delta

> Status note (2026-12-10): implementation details are being finalized in `docs/design/grounded-quiz-v1.md`. Ollama/bge-m3 are available on the target machine; retrieval will be hybrid (bge-m3 + lexical) with a lexical fallback. Do not implement until the design is approved.

## Purpose

Defines the personal knowledge base contract: batch material ingestion, chapter and section structure, section-aware chunking, embeddings, material-first retrieval, section-level citations, node mapping, and visible ingestion status.

## ADDED Requirements

### Requirement: Batch material import

The system SHALL accept `.pdf`, `.md`, `.txt`, `.html`, and `.htm` files in one import request, SHALL treat one file as one chapter, and SHALL report a per-file status of ready, pending, or failed.

#### Scenario: Import multiple files
- **WHEN** the user imports several supported files at once
- **THEN** each file receives its own status, and one failed file does not discard the others

#### Scenario: Reject an unsupported type
- **WHEN** the user imports a `.docx` file alongside supported files
- **THEN** the `.docx` file is rejected with an error while supported files continue

#### Scenario: Deduplicate identical content
- **WHEN** the user imports a file whose content hash already exists
- **THEN** the existing material is returned and no second file or material is created

### Requirement: Text extraction

The system SHALL extract body text from text-based PDFs, SHALL normalize encoding to UTF-8, and SHALL reject scanned or image-only PDFs because OCR is out of scope.

#### Scenario: Extract a text PDF
- **WHEN** a text-based PDF is imported
- **THEN** its body text and detected headings become available for structure and chunking

#### Scenario: Reject a scanned PDF
- **WHEN** a PDF has no extractable text layer
- **THEN** the file is marked failed with a clear "text PDF required" error

#### Scenario: Normalize Chinese encoding
- **WHEN** a text file is encoded as GBK or has a UTF-8 BOM
- **THEN** the stored text is normalized to UTF-8 without mojibake

### Requirement: Chapter and section structure

The system SHALL preserve a material → chapter → section hierarchy, SHALL derive a chapter title from document structure with a filename fallback, and SHALL allow the user to edit the title.

#### Scenario: Detect chapter and sections
- **WHEN** a file with a clear heading hierarchy is imported
- **THEN** it is stored as one chapter with ordered sections, and each section has a stable path

#### Scenario: Fall back to the filename
- **WHEN** a file has no usable outline or first heading
- **THEN** the chapter title falls back to the filename and remains editable

#### Scenario: Cite a section
- **WHEN** a retrieved chunk belongs to section 2.3 of chapter 2
- **THEN** its citation identifies the material, chapter, and section

### Requirement: Section-aware chunking

The system SHALL chunk within section boundaries, SHALL use a configured target range of 500-800 tokens with about 15% overlap, and SHALL assign a stable content-based chunk ID including the chapter and section path plus chunker and normalization versions.

#### Scenario: Chunk within a section
- **WHEN** a long section is processed
- **THEN** its chunks do not cross into another section unless the section itself is shorter than the minimum size

#### Scenario: Keep IDs stable for unchanged text
- **WHEN** the same section is re-ingested without text changes
- **THEN** its chunk IDs are unchanged

#### Scenario: Change IDs for changed text
- **WHEN** a section's canonical text changes
- **THEN** its chunk IDs change and the old IDs are not reused

### Requirement: Re-ingest and stale mapping

The system SHALL keep unchanged sections stable on re-ingest, SHALL mark changed or removed sections and their mappings stale, and SHALL NOT silently re-point mappings or retain the old section's full text.

#### Scenario: Re-ingest an unchanged file
- **WHEN** a file is re-imported without changes
- **THEN** existing chunk IDs and mappings remain valid

#### Scenario: Re-ingest a changed file
- **WHEN** a section's text changes
- **THEN** that section and its node mappings are marked stale and require review

#### Scenario: Do not silently re-point
- **WHEN** a stale mapping exists
- **THEN** the system keeps it visible as stale instead of assigning the new chunk to the same node automatically

### Requirement: Embedding and index versioning

The system SHALL embed chunks with a recorded model and dimension, SHALL persist the vectors, and SHALL re-index when the embedding model or chunker version changes.

#### Scenario: Store embedding metadata
- **WHEN** chunks are embedded
- **THEN** the stored record includes the model, dimension, and update timestamp

#### Scenario: Change the embedding model
- **WHEN** the configured embedding model changes
- **THEN** affected chunks are re-embedded and the retrieval threshold is re-calibrated

### Requirement: Material-first retrieval and coverage

The system SHALL retrieve chunks with node-scoped search first and full-material fallback, SHALL return a bounded top-k set with section citations, and SHALL distinguish full, partial, and zero coverage.

#### Scenario: Answer within the current node
- **WHEN** a question is covered by the current node's chunks
- **THEN** the answer uses those chunks with section-level citations

#### Scenario: Fall back to the full material
- **WHEN** the current node has no relevant chunk but another chapter does
- **THEN** the system answers from the full material and labels the answer as outside the current node

#### Scenario: Report zero coverage
- **WHEN** no material chunk passes the retrieval threshold
- **THEN** the system says the material does not cover the question and offers general knowledge or a different node/material

#### Scenario: Ask to narrow partial coverage
- **WHEN** only part of the question is covered
- **THEN** the system asks the user to narrow the question instead of claiming full coverage

### Requirement: Section-level citations

The system MUST attach citations derived from retrieved chunks to each grounded answer, and the citation MUST include material, chapter, and section; page MAY be included when available.

#### Scenario: Return citation fields
- **WHEN** a grounded answer is produced
- **THEN** each citation includes material, chapter, section, and a source quote or chunk reference

#### Scenario: Do not cite general knowledge as material
- **WHEN** the answer uses general knowledge rather than material
- **THEN** no material citation is attached and the answer is labeled as general knowledge

### Requirement: Node mapping with review

The system SHALL map chunks or sections to concept-map nodes, SHALL auto-accept high-confidence mappings with an audit record, and SHALL require review for low-confidence or stale mappings.

#### Scenario: Auto-accept a high-confidence mapping
- **WHEN** a mapping's confidence is above the configured threshold
- **THEN** it is accepted and an audit record is stored

#### Scenario: Review a low-confidence mapping
- **WHEN** a mapping's confidence is below the threshold or it is stale
- **THEN** it appears in a review queue and is not treated as confirmed

### Requirement: Knowledge base UI

The system SHALL show a materials → chapters → sections tree with ingestion and mapping status, SHALL display chunk counts, and SHALL open the cited section when a citation is activated. The knowledge base SHALL be shared across conversations.

#### Scenario: Show tree and status
- **WHEN** the user opens the knowledge base panel
- **THEN** materials, chapters, and sections are listed with ready, pending, failed, or stale status

#### Scenario: Open a citation target
- **WHEN** the user activates a section citation
- **THEN** the knowledge base panel opens that material, chapter, and section

### Requirement: Agent retrieval integration

The system SHALL serve the agent's `search_materials` tool from the knowledge base and MUST NOT use fixture materials for production retrieval.

#### Scenario: Search the real knowledge base
- **WHEN** the agent answers a material question
- **THEN** `search_materials` returns chunks stored from imported materials

#### Scenario: No fixture fallback
- **WHEN** the knowledge base has no matching chunk
- **THEN** the system reports no coverage instead of returning fixture content

### Requirement: Retrieval evaluation

The system SHALL provide a labeled retrieval set containing five material-in, five material-out, and five partial-coverage questions with hard negatives, and SHALL report section-citation accuracy and coverage correctness.

#### Scenario: Reproduce the threshold
- **WHEN** the retrieval evaluation runs
- **THEN** the stored threshold configuration reproduces the labeled results

#### Scenario: Measure citation accuracy
- **WHEN** the evaluation answers material-in questions
- **THEN** each grounded answer cites the labeled section rather than an unrelated section

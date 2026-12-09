# Spec Delta

## Purpose

Defines the continuous voice input contract: a single activation starts a multi-turn voice session, voice activity detection segments utterances, endpointing advances turns automatically, and playback gates microphone processing without echo cancellation or voice barge-in.

## ADDED Requirements

### Requirement: Continuous voice session lifecycle

The system SHALL start a continuous voice session when the user activates the conversation control once, and SHALL keep microphone capture active across multiple turns until the session ends.

#### Scenario: Start a continuous session
- **WHEN** the user activates the conversation control while the system is idle
- **THEN** the system enters the listening state and keeps microphone capture active for subsequent turns

#### Scenario: End a session by control
- **WHEN** the user activates the conversation control while a session is active
- **THEN** the system ends the session, stops microphone capture, and returns to idle

#### Scenario: End a session by silence timeout
- **WHEN** no speech is detected for the configured silence timeout of 3-5 minutes
- **THEN** the system ends the session, records the timeout as the end reason, and returns to idle

### Requirement: Voice activity segmentation and duration limits

The system SHALL use voice activity detection to identify utterance boundaries, SHALL discard speech shorter than 300 ms, and SHALL force an endpoint when an utterance exceeds 60 seconds.

#### Scenario: Discard a too-short utterance
- **WHEN** voice activity lasts less than 300 ms followed by silence
- **THEN** the system discards the segment, shows a "did not catch that" notice, and continues listening without calling ASR or the LLM

#### Scenario: Force endpoint on a long utterance
- **WHEN** continuous speech reaches 60 seconds
- **THEN** the system ends the utterance, proceeds to ASR, and continues the turn

### Requirement: Endpoint detection

The system SHALL finalize an utterance after 600 ms of silence, and SHALL extend the silence window to 800-1000 ms when the latest partial transcript ends with an incomplete expression.

#### Scenario: Finalize a complete utterance
- **WHEN** the user stops speaking and 600 ms of silence follow a complete question
- **THEN** the system finalizes the utterance and starts the turn

#### Scenario: Extend the window for an incomplete expression
- **WHEN** the user pauses after an incomplete expression such as "因为", "然后", or "就是"
- **THEN** the system waits up to 1000 ms before finalizing

#### Scenario: Resume during the extension window
- **WHEN** the user starts speaking again before the endpoint is confirmed
- **THEN** the system cancels the endpoint and continues capturing the same utterance

### Requirement: Half-duplex playback gating

While TTS audio is playing, the system MUST NOT run voice activity detection or ASR on captured audio and MUST NOT create a new turn; after playback and a 150-250 ms drain, the system SHALL resume listening automatically.

#### Scenario: Speech during playback is not a turn
- **WHEN** the user speaks while assistant audio is playing
- **THEN** the system discards that captured speech, does not start ASR, and does not create a new turn

#### Scenario: Automatic re-listen after playback
- **WHEN** the last audio frame finished playing and the drain interval has elapsed
- **THEN** the system returns to listening without requiring another activation

### Requirement: Persistent voice session transport

The system SHALL use one persistent WebSocket connection per voice session, SHALL deliver ASR partial results when the ASR provider supports streaming, SHALL always deliver a final ASR result, and SHALL assign a turn identifier when an endpoint is confirmed.

#### Scenario: Multiple turns on one connection
- **WHEN** the user completes three utterances in one session
- **THEN** the system sends all three turns over the same connection and emits one final event per turn

#### Scenario: Ordered turn events
- **WHEN** a turn completes
- **THEN** the client receives ASR final, LLM deltas, TTS start, audio frames, turn done, and a re-listen event in that order

#### Scenario: ASR without partial support
- **WHEN** the ASR provider does not produce partial results
- **THEN** the system still delivers a final result and finalizes the turn using the silence-based endpoint

### Requirement: Voice error handling and text fallback

The system SHALL return a retryable error envelope for recoverable voice failures, SHALL skip the LLM when ASR returns empty text, and SHALL offer text input when microphone permission is denied.

#### Scenario: Microphone permission denied
- **WHEN** the browser denies microphone permission at session start
- **THEN** the system shows an error with a retry action and offers text input

#### Scenario: Empty ASR result
- **WHEN** ASR returns empty text for a finalized utterance
- **THEN** the system does not call the LLM, shows a "did not catch that" notice, and resumes listening

#### Scenario: ASR timeout
- **WHEN** ASR does not return a final result within the configured timeout
- **THEN** the system retries once and surfaces a retryable error if the retry also fails

### Requirement: Voice session observability

The system SHALL record voice activity start and end, endpoint confirmation, playback end, and re-listen timestamps for each session, and SHALL report p50/p95 latency from those recorded events.

#### Scenario: Per-turn latency events
- **WHEN** a voice turn completes
- **THEN** the recorded events show voice activity start, voice activity end, endpoint confirmation, playback end, and re-listen in a consistent order

#### Scenario: First visible reaction
- **WHEN** voice activity starts
- **THEN** the client shows a visible listening reaction within 300 ms of the recorded start

### Requirement: Voice session persistence

The system SHALL persist the session mode and end reason, and SHALL persist each turn's endpoint reason together with its voice activity timestamps.

#### Scenario: Persist session end reason
- **WHEN** a session ends by user control or silence timeout
- **THEN** the stored session row records the corresponding end reason

#### Scenario: Persist turn endpoint reason
- **WHEN** a turn ends because of silence, maximum duration, session end, or abort
- **THEN** the stored turn row records the corresponding endpoint reason and voice activity timestamps

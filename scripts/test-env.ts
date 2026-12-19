/**
 * Imported first by tests that talk to a stand-in for xAI: they need the server to have "a key", and must
 * not depend on a real one being in the environment. Nothing is ever sent with it.
 */
process.env.XAI_API_KEY ||= 'xai-test-key-not-a-real-one-0000'

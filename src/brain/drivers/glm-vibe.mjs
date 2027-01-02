// Stratum-0 (3RI) isolated harness driver for Z.ai GLM 5.3 hosted through Mistral Vibe (`vibe`).
import { mistralVibeDriver } from './mistral-vibe.mjs';

export const glmDriver = {
  ...mistralVibeDriver,
  id: 'glm-vibe',
  family: 'zai',
  knownQuirks: [
    ...mistralVibeDriver.knownQuirks,
    'GLM 5.3 is Mistral-hosted in Vibe (publisher zai): pin zai-glm-5-3 and family zai instead of inheriting the Mistral publisher catalog filter.',
  ],
};

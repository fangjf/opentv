import type { UpscaleReview } from '../../shared/runway.ts';
import type { NodeModelValidationContext } from '../workflows/execution-provider.ts';

export interface ImageGenerationRequest {
  batchItem?: import('../workflows/image-batches.ts').ImageBatchItem;
  requireImageBatch?: boolean;
  beforeResume?: () => Promise<void>;
  upscaleReview?: UpscaleReview;
  resolvedMask?: NodeModelValidationContext['resolvedMask'];
  beforeDispatch?: () => Promise<void>; onDispatchRejected?: () => void;
  requiredProviderId?: string;
  model?: string;
  providerId?: string;
  prompt: string;
  negativePrompt?: string;
  aspectRatio?: string;
  resolution?: string;
  background?: 'auto' | 'opaque' | 'transparent';
  outscale?: number;
  mode?: string;
  referenceImages?: Array<string | Buffer>;
  consistencyImagePaths?: string[];
  extraParams?: Record<string, unknown>;
  saveToPath?: string;
  idempotencyKey?: string;
  onProgress?: (status: string) => void | Promise<void>;
  onProgressUpdate?: (progress: number, message?: string) => void;
  signal?: AbortSignal;
}

export interface OpenDesignImageOptions {
  batchItem?: import('../workflows/image-batches.ts').ImageBatchItem;
  beforeDispatch?: () => Promise<void>;
  onProgress?: (progress: number, message?: string) => void;
  model: string;
  prompt: string;
  aspectRatio?: string;
  resolution?: string;
  background?: 'auto' | 'opaque' | 'transparent';
  referenceImages?: Array<string | Buffer>;
  idempotencyKey?: string;
  workspaceId?: string;
  workspaceByUser?: Record<string, string>;
  signal?: AbortSignal;
}

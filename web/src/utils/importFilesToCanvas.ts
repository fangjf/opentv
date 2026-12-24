import {
  buildTextNodeDataFromContent,
  classifyDroppedFile,
  computeDropPositions,
  inferAspectRatioFromDimensions,
  type DroppedAssetClassification,
} from '@shared/asset-drop';
import { useAppStore } from '@/store/useAppStore';
import { clearUploadPreviewUrl, setUploadPreviewUrl } from './uploadPreviewCache';

export interface SpawnLocalFilesOptions {
  projectId: string;
  canvasId: string;
  files: File[];
  flowOrigin: { x: number; y: number };
  targetNodeId?: string | null;
  isZh: boolean;
  onNodesCreated?: (createdNodeIds: string[]) => void;
}

export async function spawnLocalFilesToCanvas(
  opts: SpawnLocalFilesOptions,
): Promise<{ createdCount: number }> {
  const { projectId, canvasId, files, flowOrigin, targetNodeId, isZh, onNodesCreated } = opts;
  const store = useAppStore.getState();

  const validEntries: Array<{ file: File; cls: DroppedAssetClassification }> = [];
  const unsupportedNames: string[] = [];
  for (const file of files) {
    const cls = classifyDroppedFile(file.name, file.type);
    if (cls) {
      validEntries.push({ file, cls });
    } else {
      unsupportedNames.push(file.name);
    }
  }

  if (unsupportedNames.length > 0) {
    store.pushToast(
      isZh
        ? `不支持的文件格式：${unsupportedNames.slice(0, 3).join('、')}${unsupportedNames.length > 3 ? ' 等' : ''}（支持图片、视频、音频、文本、3D 模型）`
        : `Unsupported format: ${unsupportedNames.slice(0, 3).join(', ')} (supports image, video, audio, text, 3D)`,
      'warning',
    );
  }
  if (validEntries.length === 0) {
    return { createdCount: 0 };
  }

  const targetStageNode =
    validEntries.length === 1 && targetNodeId
      ? store.getActiveCanvas()?.nodes.find((n) => n.id === targetNodeId && n.type === 'stage3d')
      : undefined;

  const positions = computeDropPositions(flowOrigin, validEntries.length);
  const createdNodeIds: string[] = [];
  const uploadTasks: Array<() => Promise<void>> = [];

  for (let idx = 0; idx < validEntries.length; idx++) {
    const { file, cls } = validEntries[idx];
    const position = positions[idx];

    if (cls.isTextContent) {
      try {
        const rawText = await file.text();
        const textData = buildTextNodeDataFromContent(rawText, file.name, store.locale);
        const created = useAppStore.getState().addNode(textData.nodeType, {
          position,
          data: {
            label: textData.label,
            status: 'completed',
            prompt: textData.prompt,
            outputText: textData.outputText,
            ...(textData.scriptShots ? { scriptShots: textData.scriptShots } : {}),
          },
        });
        if (!created) continue;
        createdNodeIds.push(created.id);
        uploadTasks.push(async () => {
          try {
            const uploaded = await useAppStore.getState().uploadAsset(projectId, file, {
              category: 'script',
            });
            const current = useAppStore.getState();
            if (current.activeProjectId === projectId && current.activeCanvasId === canvasId) {
              current.updateNode(created.id, { outputAssets: [uploaded] });
            }
          } catch {
            // Text content is already populated on the node
          }
        });
      } catch (err) {
        useAppStore
          .getState()
          .pushToast(err instanceof Error ? err.message : 'Failed to read text file', 'error');
      }
      continue;
    }

    if (cls.assetKind === 'model3d') {
      if (targetStageNode && cls.isLiveGlb) {
        useAppStore.getState().updateNode(targetStageNode.id, { uploadState: 'uploading' }, false);
        uploadTasks.push(async () => {
          try {
            const uploaded = await useAppStore.getState().uploadAsset(projectId, file, {
              category: 'model3d',
            });
            const current = useAppStore.getState();
            if (current.activeProjectId === projectId && current.activeCanvasId === canvasId) {
              const latestTarget = current
                .getActiveCanvas()
                ?.nodes.find((n) => n.id === targetStageNode.id);
              const existingStage = latestTarget?.data.stage3d ?? { cameras: [], actors: [] };
              current.updateNode(targetStageNode.id, {
                status: 'completed',
                uploadState: undefined,
                outputAssets: [uploaded],
                stage3d: {
                  ...existingStage,
                  glbRelativePath: uploaded.relativePath,
                },
              });
            }
            useAppStore.getState().pushToast(
              isZh
                ? `已加载 3D 模型「${file.name}」到片场`
                : `Loaded 3D model "${file.name}" into Stage`,
              'success',
            );
          } catch (err) {
            const current = useAppStore.getState();
            if (current.activeProjectId === projectId && current.activeCanvasId === canvasId) {
              current.updateNode(targetStageNode.id, { uploadState: undefined }, false);
            }
            useAppStore
              .getState()
              .pushToast(err instanceof Error ? err.message : '3D model upload failed', 'error');
          }
        });
        continue;
      }

      const created = useAppStore.getState().addNode('stage3d', {
        position,
        data: {
          label: cls.label,
          status: 'idle',
          uploadState: 'uploading',
        },
      });
      if (!created) continue;
      createdNodeIds.push(created.id);
      uploadTasks.push(async () => {
        try {
          const uploaded = await useAppStore.getState().uploadAsset(projectId, file, {
            category: 'model3d',
          });
          const current = useAppStore.getState();
          if (current.activeProjectId === projectId && current.activeCanvasId === canvasId) {
            current.updateNode(created.id, {
              status: 'completed',
              uploadState: undefined,
              outputAssets: [uploaded],
              stage3d: {
                ...(created.data.stage3d ?? { cameras: [], actors: [] }),
                ...(cls.isLiveGlb ? { glbRelativePath: uploaded.relativePath } : {}),
              },
            });
          }
          if (!cls.isLiveGlb) {
            useAppStore.getState().pushToast(
              isZh
                ? `已保存「${file.name}」到 3D 资产（3D 片场实时预览支持 .glb / .gltf）`
                : `Saved "${file.name}" to 3D assets (live 3D viewport previews .glb / .gltf)`,
              'info',
            );
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : '3D model upload failed';
          const current = useAppStore.getState();
          if (current.activeProjectId === projectId && current.activeCanvasId === canvasId) {
            current.updateNode(created.id, {
              status: 'error',
              uploadState: 'error',
              errorMessage: message,
            });
          }
          useAppStore.getState().pushToast(message, 'error');
        }
      });
      continue;
    }

    const created = useAppStore.getState().addNode(cls.nodeType, {
      position,
      data: {
        label: cls.label,
        status: 'idle',
        uploadState: 'uploading',
      },
    });
    if (!created) continue;
    createdNodeIds.push(created.id);

    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      try {
        const blobUrl = URL.createObjectURL(file);
        setUploadPreviewUrl(created.id, blobUrl);
      } catch {
        // Ignore object URL errors
      }
    }

    uploadTasks.push(async () => {
      try {
        const uploaded = await useAppStore.getState().uploadAsset(projectId, file);
        clearUploadPreviewUrl(created.id);
        const current = useAppStore.getState();
        if (current.activeProjectId === projectId && current.activeCanvasId === canvasId) {
          const inferredAr = inferAspectRatioFromDimensions(uploaded.width, uploaded.height);
          current.updateNode(created.id, {
            status: 'completed',
            uploadState: undefined,
            outputAssets: [uploaded],
            ...(inferredAr ? { aspectRatio: inferredAr } : {}),
            ...(uploaded.durationSec ? { durationSec: uploaded.durationSec } : {}),
          });
        }
      } catch (err) {
        clearUploadPreviewUrl(created.id);
        const message = err instanceof Error ? err.message : 'Upload failed';
        const current = useAppStore.getState();
        if (current.activeProjectId === projectId && current.activeCanvasId === canvasId) {
          current.updateNode(created.id, {
            status: 'error',
            uploadState: 'error',
            errorMessage: message,
          });
        }
        useAppStore.getState().pushToast(message, 'error');
      }
    });
  }

  onNodesCreated?.(createdNodeIds);

  if (uploadTasks.length > 0) {
    await Promise.allSettled(uploadTasks.map((fn) => fn()));
    const current = useAppStore.getState();
    if (current.activeProjectId === projectId && current.activeCanvasId === canvasId) {
      await current.saveActiveCanvas(true);
    }
  }

  return { createdCount: createdNodeIds.length };
}

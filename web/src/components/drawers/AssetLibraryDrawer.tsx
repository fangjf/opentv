import { MediaThumbnail } from '@/components/common/MediaThumbnail';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import RiAddLine from 'open-design-ui/icons/add-line';
import RiAppsLine from 'open-design-ui/icons/apps-line';
import RiFileTextLine from 'open-design-ui/icons/file-text-line';
import RiFilmLine from 'open-design-ui/icons/film-line';
import RiFolderAddLine from 'open-design-ui/icons/folder-add-line';
import RiImageLine from 'open-design-ui/icons/image-line';
import RiLoader4Line from 'open-design-ui/icons/loader-4-line';
import RiMultiImageLine from 'open-design-ui/icons/multi-image-line';
import RiMusic2Line from 'open-design-ui/icons/music-2-line';
import RiSearchLine from 'open-design-ui/icons/search-line';
import RiUpload2Line from 'open-design-ui/icons/upload-2-line';
import { ModelAssetIcon } from '@/components/common/ToolIcons';
import { openMediaLightbox } from '@/utils/nodeVisuals';
import { useI18n } from '@/store/useI18n';
import { IconButton } from 'open-design-ui/icon-button';
import { Button } from 'open-design-ui/button';
import { cn } from 'open-design-ui/cn';
import { Tabs, TabsIndicator, TabsList, TabsTrigger } from 'open-design-ui/tabs';
import {
  ASSET_UPLOAD_ACCEPT,
  buildTextNodeDataFromContent,
  inferAspectRatioFromDimensions,
} from '@shared/asset-drop';
import { isExternalAssetUrl } from '@shared/asset-urls';
import type { AssetCategory, AssetItem } from '@shared/types';
import { api } from '@/api/client';
import { useAppStore } from '@/store/useAppStore';
import { trackUiClick } from '@/tracking/tracert';
import { OPENTV_ASSET_MIME } from '@/utils/canvasDrop';
import { FloatingDrawerShell } from './FloatingDrawerShell';

type AssetDrawerTab = 'local' | 'history' | 'team' | 'upload';

const assetCategoryNames: Record<AssetCategory, string> = {
  character: '角色', scene: '场景', item: '道具', image: '图片', video: '视频',
  final: '成片', audio: '音频', script: '剧本', model3d: '3D 模型', other: '其他',
};

let pendingAssetDrawerTab: AssetDrawerTab | null = null;

export function requestAssetDrawerTab(tab: AssetDrawerTab): void {
  pendingAssetDrawerTab = tab;
  const state = useAppStore.getState();
  state.setActiveDrawer('assets');
  state.uiEvents.dispatchEvent(new CustomEvent('opentv:asset-drawer-tab', { detail: { tab } }));
}

export const AssetLibraryDrawer: React.FC = () => {
  const t = useI18n();
  const locale = useAppStore((s) => s.locale);
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const projectAssets = useAppStore((s) => s.projectAssets);
  const allAssets = useAppStore((s) => s.allAssets);
  const refreshProjectAssets = useAppStore((s) => s.refreshProjectAssets);
  const refreshAllAssets = useAppStore((s) => s.refreshAllAssets);
  const uploadAsset = useAppStore((s) => s.uploadAsset);
  const addNode = useAppStore((s) => s.addNode);
  const openModal = useAppStore((s) => s.openModal);
  const openDirector3D = useAppStore((s) => s.openDirector3D);
  const pushToast = useAppStore((s) => s.pushToast);

  const [tab, setTab] = useState<AssetDrawerTab>(() => {
    const initial = pendingAssetDrawerTab ?? 'local';
    pendingAssetDrawerTab = null;
    return initial;
  });
  const [scope, setScope] = useState<'project' | 'all'>('project');
  const [kindFilter, setKindFilter] = useState<'all' | 'image' | 'video' | 'audio' | 'script' | 'model3d'>('all');
  const [query, setQuery] = useState('');
  const [uploading, setUploading] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const isZh = locale === 'zh-CN';

  useEffect(() => {
    const uiEvents = useAppStore.getState().uiEvents;
    const onTabRequest = (ev: Event) => {
      const requested = (ev as CustomEvent<{ tab?: AssetDrawerTab }>).detail?.tab;
      if (requested) {
        pendingAssetDrawerTab = null;
        setTab(requested);
      }
    };
    uiEvents.addEventListener('opentv:asset-drawer-tab', onTabRequest);
    return () => {
      uiEvents.removeEventListener('opentv:asset-drawer-tab', onTabRequest);
    };
  }, []);

  useEffect(() => {
    if (scope === 'all') {
      void refreshAllAssets();
    } else if (activeProjectId) {
      void refreshProjectAssets(activeProjectId);
    }
  }, [scope, activeProjectId, refreshAllAssets, refreshProjectAssets]);

  const rawAssets: AssetItem[] = useMemo(() => {
    if (scope === 'all') return allAssets;
    if (!activeProjectId) return [];
    return projectAssets[activeProjectId] ?? [];
  }, [scope, allAssets, activeProjectId, projectAssets]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rawAssets.filter((a) => {
      if (tab === 'history' && a.source !== 'generated') return false;
      if (tab === 'upload' && a.source !== 'uploaded') return false;
      if (tab === 'team' && a.category !== 'character' && a.category !== 'scene' && a.category !== 'final') {
        return false;
      }
      if (kindFilter !== 'all' && a.kind !== kindFilter) return false;
      if (q && !a.name.toLowerCase().includes(q) && !a.relativePath.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [rawAssets, tab, kindFilter, query]);

  const handleUploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0 || !activeProjectId) return;
    trackUiClick('asset_drawer', 'upload_asset', {
      file_count: files.length,
      work_id: activeProjectId,
    });
    setUploading(true);
    try {
      for (const file of Array.from(files)) {
        await uploadAsset(activeProjectId, file);
      }
      pushToast(isZh ? `已上传 ${files.length} 个本地素材` : `Uploaded ${files.length} asset(s)`, 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Upload failed', 'error');
    } finally {
      setUploading(false);
    }
  };

  const spawnAssetNode = async (source: AssetItem) => {
    if (!activeProjectId) return;
    trackUiClick('asset_drawer', 'insert_asset', {
      asset_kind: source.kind,
      work_id: activeProjectId,
    });
    let asset = source;
    if (source.projectId !== activeProjectId && !isExternalAssetUrl(source.url)) {
      const canvasId = useAppStore.getState().activeCanvasId;
      try {
        asset = await api.copyAsset(activeProjectId, source.projectId, source.relativePath);
      } catch (err) {
        pushToast(err instanceof Error ? err.message : 'Asset copy failed', 'error');
        return;
      }
      void refreshProjectAssets(activeProjectId);
      const current = useAppStore.getState();
      if (current.activeProjectId !== activeProjectId || current.activeCanvasId !== canvasId) return;
    }
    if (asset.kind === 'model3d') {
      const isLiveGlb = /\.(glb|gltf)$/i.test(asset.name) || /\.(glb|gltf)$/i.test(asset.relativePath);
      if (isLiveGlb) {
        const created = addNode('stage3d', {
          data: {
            label: asset.name,
            status: 'completed',
            outputAssets: [asset],
            stage3d: {
              cameras: [],
              actors: [],
              glbRelativePath: asset.relativePath,
            },
          },
        });
        if (created) {
          openDirector3D(created.id);
        }
        pushToast(
          isZh ? `已将「${asset.name}」添加到 3D 导演台` : `Opened "${asset.name}" in 3D Director Stage`,
          'success',
        );
      } else {
        openModal('sculta-3d', asset.relativePath);
      }
      return;
    }
    if (asset.kind === 'script') {
      let rawText = asset.prompt ?? '';
      try {
        const url = api.getAssetFileUrl(activeProjectId, asset);
        if (url) {
          const resp = await fetch(url);
          if (resp.ok) rawText = await resp.text();
        }
      } catch {
        // Fall back to stored prompt metadata
      }
      const textData = buildTextNodeDataFromContent(rawText, asset.name, locale);
      addNode(textData.nodeType, {
        data: {
          label: textData.label,
          status: 'completed',
          prompt: textData.prompt,
          outputText: textData.outputText,
          outputAssets: [asset],
          ...(textData.scriptShots ? { scriptShots: textData.scriptShots } : {}),
        },
      });
      pushToast(isZh ? `已将「${asset.name}」添加到画布` : `Added "${asset.name}" to canvas`, 'success');
      return;
    }
    const nodeType =
      asset.kind === 'video' ? 'video' : asset.kind === 'audio' ? 'audio' : 'image';
    const inferredAr = inferAspectRatioFromDimensions(asset.width, asset.height);
    addNode(nodeType, {
      data: {
        label: asset.name,
        status: 'completed',
        outputAssets: [asset],
        ...(inferredAr ? { aspectRatio: inferredAr } : {}),
        ...(asset.durationSec ? { durationSec: asset.durationSec } : {}),
        prompt: asset.prompt,
        model: asset.model,
      },
    });
    pushToast(isZh ? `已将「${asset.name}」添加到画布` : `Added "${asset.name}" to canvas`, 'success');
  };

  return (
    <FloatingDrawerShell
      ariaLabel={isZh ? '资产库' : 'Asset Library'}
      title={isZh ? '资产库' : 'Asset Library'}
      count={filtered.length}
      expandable
    >
      <div className="otv-chip-rail">
        {(
          [
            { id: 'local', label: isZh ? '本地资产' : 'Local' },
            { id: 'history', label: isZh ? '生成历史' : 'Generated' },
            { id: 'team', label: isZh ? '团队保存' : 'Saved' },
            { id: 'upload', label: isZh ? '上传素材' : 'Uploads' },
          ] as const
        ).map((item) => (
          <Button
            key={item.id}
            type="button"
            variant="plain"
            className={cn('otv-chip', tab === item.id && 'active')}
            onClick={() => {
              setTab(item.id);
              trackUiClick('asset_drawer', 'switch_tab', { option_value: item.id });
            }}
          >
            {item.label}
          </Button>
        ))}
      </div>

      <div className="otv-drawer-row-controls">
        <Tabs
          variant="pill"
          size="sm"
          value={scope}
          onValueChange={(value) => {
            const nextScope = value as 'project' | 'all';
            setScope(nextScope);
            trackUiClick('asset_drawer', 'switch_scope', { option_value: nextScope });
          }}
          className="otv-asset-scope"
        >
          <TabsList className="w-full" aria-label={isZh ? '素材范围' : 'Asset scope'}>
            <TabsIndicator />
            <TabsTrigger value="project" className="px-2">
              {isZh ? '本项目' : 'Project'}
            </TabsTrigger>
            <TabsTrigger value="all" className="px-2">
              {isZh ? '全部项目' : 'All Projects'}
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={ASSET_UPLOAD_ACCEPT}
          className="hidden"
          onChange={(e) => {
            void handleUploadFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <Button
          type="button"
          variant="primary"
          size="sm"
          loading={uploading}
          disabled={!activeProjectId}
          icon={<RiUpload2Line size={13} aria-hidden="true" />}
          onClick={() => fileInputRef.current?.click()}
        >
          <span>{uploading ? (isZh ? '上传中' : 'Uploading') : isZh ? '上传' : 'Upload'}</span>
        </Button>
      </div>

      <div className="otv-search-wrap">
        <RiSearchLine size={14} className="otv-subtle" aria-hidden="true" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={isZh ? '搜索本地图片、视频或音频...' : 'Filter local assets...'}
        />
      </div>

      <div className="otv-chip-rail">
        {(
          [
            { id: 'all', label: isZh ? '全部' : 'All', icon: <RiAppsLine size={12} aria-hidden="true" /> },
            { id: 'image', label: isZh ? '图片' : 'Images', icon: <RiImageLine size={12} aria-hidden="true" /> },
            { id: 'video', label: isZh ? '视频' : 'Videos', icon: <RiFilmLine size={12} aria-hidden="true" /> },
            { id: 'audio', label: isZh ? '音频' : 'Audio', icon: <RiMusic2Line size={12} aria-hidden="true" /> },
            { id: 'script', label: isZh ? '文本/脚本' : 'Text', icon: <RiFileTextLine size={12} aria-hidden="true" /> },
            { id: 'model3d', label: isZh ? '3D 模型' : '3D', icon: <ModelAssetIcon size={12} /> },
          ] as const
        ).map((k) => (
          <Button
            key={k.id}
            type="button"
            variant="plain"
            className={cn('otv-chip', kindFilter === k.id && 'active')}
            onClick={() => setKindFilter(k.id)}
          >
            {k.icon}
            <span>{k.label}</span>
          </Button>
        ))}
      </div>

      {filtered.length === 0 && !uploading ? (
        <div className="otv-muted otv-drawer-empty otv-asset-empty">
          <RiMultiImageLine size={24} className="otv-subtle" aria-hidden="true" />
          <div className="otv-asset-empty-title">
            {query.trim() || kindFilter !== 'all'
              ? isZh
                ? '暂无匹配素材'
                : 'No matching assets'
              : tab === 'history'
                ? isZh
                  ? '暂无生成历史'
                  : 'No generated assets yet'
                : isZh
                  ? '暂无本地素材'
                  : 'No local assets yet'}
          </div>
          <div className="otv-asset-empty-desc">
            {tab === 'history'
              ? isZh
                ? '在画布运行图片、视频或音频节点后，生成结果会自动保存在这里。'
                : 'Generated images, videos, and audio from canvas nodes appear here.'
              : isZh
                ? '上传本地图片、视频、音频、脚本或 3D 模型，或连接本地文件夹随时取用。'
                : 'Upload local images, videos, audio, scripts, or 3D models, or link a local folder.'}
          </div>
          {(tab === 'local' || tab === 'upload') && !query.trim() && (
            <div className="otv-asset-empty-actions">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={!activeProjectId}
                icon={<RiUpload2Line size={13} aria-hidden="true" />}
                onClick={() => fileInputRef.current?.click()}
              >
                <span>{isZh ? '上传本地文件' : 'Upload Local Files'}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                icon={<RiFolderAddLine size={13} aria-hidden="true" />}
                onClick={() => openModal('link-folder')}
              >
                <span>{isZh ? '连接本地文件夹' : 'Link Local Folder'}</span>
              </Button>
            </div>
          )}
        </div>
      ) : (
        <div className="otv-asset-grid-2">
          {uploading && (
            <div className="otv-asset-skeleton" aria-label={isZh ? '正在上传素材' : 'Uploading asset'}>
              <div className="otv-asset-skeleton-thumb">
                <RiLoader4Line size={20} className="otv-spin" aria-hidden="true" />
              </div>
              <div className="otv-asset-skeleton-label otv-subtle">
                {isZh ? '正在导入本地素材…' : 'Uploading asset…'}
              </div>
            </div>
          )}
          {filtered.map((asset) => {
            const src = api.getAssetFileUrl(asset.projectId, asset);
            const kind = asset.kind;
            const previewable = kind === 'image' || kind === 'video';
            const startDrag = (e: React.DragEvent) => {
              e.dataTransfer.setData(OPENTV_ASSET_MIME, JSON.stringify(asset));
              e.dataTransfer.effectAllowed = 'copy';
            };
            const category = asset.kind === 'model3d' ? asset.kind : (asset.category ?? asset.kind);
            return (
              <div
                key={`${asset.projectId}:${asset.relativePath}`}
                className="otv-asset-tile"
                draggable={!previewable}
                onDragStart={previewable ? undefined : startDrag}
                title={previewable ? undefined : t.app.mediaPreview.insertHint}
              >
                {previewable && (
                  <Button
                    draggable
                    onDragStart={startDrag}
                    type="button"
                    variant="plain"
                    className="otv-asset-tile-preview"
                    title={t.app.mediaPreview.original}
                    aria-label={`${t.app.mediaPreview.original} · ${asset.name}`}
                    onClick={() => openMediaLightbox({ kind, url: src, title: asset.name })}
                  />
                )}
                <div className="otv-asset-thumb">
                  {asset.kind === 'image' && <MediaThumbnail src={src} alt={asset.name} />}
                  {asset.kind === 'video' && <MediaThumbnail src={src} kind="video" />}
                  {asset.kind === 'audio' && <RiMusic2Line size={22} className="otv-subtle" aria-hidden="true" />}
                  {asset.kind === 'script' && <RiFileTextLine size={22} className="otv-subtle" aria-hidden="true" />}
                  {asset.kind === 'model3d' && <ModelAssetIcon size={22} className="otv-accent-text" />}
                  {asset.kind !== 'image' &&
                    asset.kind !== 'video' &&
                    asset.kind !== 'audio' &&
                    asset.kind !== 'script' &&
                    asset.kind !== 'model3d' && <RiImageLine size={20} className="otv-subtle" aria-hidden="true" />}
                  <span className="otv-badge otv-drawer-badge-abs">
                    {asset.kind === 'video' ? (
                      <RiFilmLine size={10} aria-hidden="true" />
                    ) : asset.kind === 'audio' ? (
                      <RiMusic2Line size={10} aria-hidden="true" />
                    ) : asset.kind === 'script' ? (
                      <RiFileTextLine size={10} aria-hidden="true" />
                    ) : asset.kind === 'model3d' ? (
                      <ModelAssetIcon size={10} />
                    ) : (
                      <RiImageLine size={10} aria-hidden="true" />
                    )}
                    {isZh ? assetCategoryNames[category] : category === 'model3d' ? '3D model' : category}
                  </span>
                </div>
                <div className="otv-asset-footer">
                  <span className="otv-asset-name">{asset.name}</span>
                  <IconButton
                    type="button"
                    variant="secondary"
                    size="xs"
                    className="otv-asset-add"
                    title={t.app.mediaPreview.add}
                    aria-label={t.app.mediaPreview.add}
                    onClick={() => void spawnAssetNode(asset)}
                    icon={<RiAddLine size={14} aria-hidden="true" />}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </FloatingDrawerShell>
  );
};

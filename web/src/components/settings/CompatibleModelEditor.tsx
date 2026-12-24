import { matchesCatalogId } from './byok';
import { byok } from '../../i18n/byok';
import { useAppStore } from '../../store/useAppStore';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { referenceProtocol } from '@shared/video-references';
import { compatibleVideoProtocol, isManualCompatibleModel } from '@shared/compatible-provider';
import { compatibleInputLimit, readCompatibleDeclaration } from '@shared/compatible-capabilities';
import type { CompatibleModelDeclaration, CompatibleProtocol, ModelDescriptor, ModelModality, ProviderConfig } from '@shared/types';
import { useI18n } from '../../store/useI18n';
import { SelectDropdown } from '../common/SelectDropdown';

const protocols = {
  text: ['chat-completions'],
  image: ['images', 'openai-images-edit', 'openai-images-edit-json'],
  video: ['openai-videos', 'agnes-video', 'runway-video-upscale', 'openrouter-video-upscale', 'sync-lipsync', 'runway-reference', 'openrouter-reference'],
  audio: ['openai-speech', 'elevenlabs-music', 'elevenlabs-sfx', 'openai-transcription'],
} as const satisfies Record<ModelModality, readonly CompatibleProtocol[]>;

const audioTasks: Partial<Record<CompatibleProtocol, CompatibleModelDeclaration['audioTask']>> = {
  'openai-speech': 'speech', 'elevenlabs-music': 'music', 'elevenlabs-sfx': 'sound-effects',
  'openai-transcription': 'transcription',
};

interface Props {
  provider: ProviderConfig;
  models: ModelDescriptor[];
  initialId: string;
  busy: boolean;
  onSave: (models: ModelDescriptor[]) => void;
  onClose: () => void;
}

export function CompatibleModelEditor(props: Props) {
  const t = useI18n().modelDeclaration;
  const copy = byok[useAppStore(state => state.locale)];
  const list = useId();
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(props.initialId);
  const id = value.trim();
  const saved = props.provider.customModels ?? [];
  const ids = new Set([...saved, ...props.models].map(m => m.id).filter(Boolean));
  useEffect(() => {
    input.current?.focus();
    input.current?.scrollIntoView({ block: 'center' });
  }, []);
  return (
    <div className="otv-sc-card otv-sc-card-pad" data-testid="model-declaration">
      <label className="otv-sc-field">
        <span className="otv-sc-field-label">{t.id}</span>
        <input ref={input} className="otv-sc-input" list={list} placeholder={t.placeholder} disabled={props.busy}
          value={value} onChange={e => setValue(e.target.value)} />
        <datalist id={list}>{Array.from(ids, key => <option key={key} value={key} />)}</datalist>
      </label>
      {id && props.models.length > 0 && !Array.from(ids).some(key => matchesCatalogId(props.provider.baseUrl ?? '', key, id)) && (
        <div role="status" className="otv-sc-connection">{copy.unlisted}</div>
      )}
      <DeclarationFields {...props} key={id} id={id} />
    </div>
  );
}

function DeclarationFields({ provider, models, id, busy, onSave, onClose }: Props & { id: string }) {
  const { app, modelDeclaration: t } = useI18n();
  const saved = provider.customModels ?? [];
  const entry = saved.find(row => row.id?.trim() === id);
  const old = entry && isManualCompatibleModel(entry) ? entry : undefined;
  const prior = old?.compatible?.declared ?? readCompatibleDeclaration(old);
  const [type, setType] = useState<ModelModality>(
    old?.modality ?? models.find(m => m.id === id)?.modality ?? entry?.modality ?? 'text');
  const [protocol, setProtocol] = useState<CompatibleProtocol | undefined>(prior.protocol);
  const showImages = type === 'image' || (type === 'video' && protocol !== 'sync-lipsync');
  const showVideos = type === 'video';
  const automatic = type === 'video' ? compatibleVideoProtocol(provider.id, provider.baseUrl ?? '', id) : 'unsupported';
  const showAudio = showVideos && referenceProtocol(protocol ?? automatic);
  const initialLimit = (key: 'maxInputImages' | 'maxInputVideos' | 'maxInputAudio') =>
    String(compatibleInputLimit(old?.capabilities?.[key], prior[key]) ?? '');
  const [images, setImages] = useState(() => showImages ? initialLimit('maxInputImages') : '');
  const [videos, setVideos] = useState(() => showVideos ? initialLimit('maxInputVideos') : '');
  const [audio, setAudio] = useState(() => showVideos ? initialLimit('maxInputAudio') : '');
  const limit = (label: string, value: string, change: (v: string) => void) => (
    <label className="otv-sc-field">
      <span className="otv-sc-field-label">{label}</span>
      <input className="otv-sc-input" inputMode="numeric" pattern="[0-9]+" placeholder={t.auto}
        value={value} onChange={e => change(e.target.value)} disabled={busy} />
    </label>
  );
  const others = saved.filter(row => row.id?.trim() !== id);
  const submit = () => {
    const sameType = old?.modality === type;
    // Legacy custom entries predate compatible metadata and carry modes directly on the row.
    const sameProtocol = sameType && protocol === prior.protocol;
    const declared: CompatibleModelDeclaration = {
      ...(sameProtocol ? prior : { available: prior.available }), modality: type, protocol,
      maxInputImages: showImages && images ? Number(images) : undefined,
      maxInputAudio: showAudio && audio ? Number(audio) : undefined,
      maxInputVideos: showVideos && videos ? Number(videos) : undefined,
    };
    if (sameProtocol && !old.compatible && old.supportsAudioOutput !== undefined) {
      declared.supportsAudioOutput = old.supportsAudioOutput;
    }
    if (type === 'image' && !sameProtocol) {
      declared.supportsImageEdits = protocol ? protocol !== 'images' : undefined;
    }
    if (type === 'audio' && !sameProtocol) declared.audioTask = protocol && audioTasks[protocol];
    // Older files store limits directly on the model. Keep unrelated metadata,
    // but never let an old limit shadow an edited or cleared declaration.
    const capabilities = sameType && old.capabilities ? { ...old.capabilities } : undefined;
    if (capabilities) {
      delete capabilities.maxInputImages;
      delete capabilities.maxInputVideos;
      delete capabilities.maxInputAudio;
      if (!sameProtocol) {
        delete capabilities.supportsImageEdits;
        delete capabilities.supportsFirstFrame;
      }
    }
    const row: ModelDescriptor = {
      ...(sameType ? old : {}), id, name: entry?.name || id, displayName: entry?.displayName || id,
      aliases: entry?.aliases, costTier: entry?.costTier ?? 'standard', available: old?.available,
      providerId: provider.id, providerKind: provider.kind, modality: type,
      capabilities, categories: sameProtocol ? old.categories ?? [] : [],
      supportedModes: sameProtocol ? old.supportedModes : undefined,
      compatible: { source: 'manual', protocol: protocol ?? automatic, declared },
    };
    if (row.available !== false) {
      delete row.disabledReason;
      delete row.unavailableReason;
    }
    if (!sameProtocol) {
      delete row.supportsAudioOutput;
      delete row.supportsReferenceImages;
      delete row.supportsFirstLastFrame;
    }
    onSave([...others, row]);
  };
  const invalidLimit = (value: string) => value !== '' && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)));
  const invalid = (showImages && invalidLimit(images)) || (showVideos && invalidLimit(videos)) || (showAudio && invalidLimit(audio));
  return (
    <>
      <div className="otv-sc-form-grid">
        <div className="otv-sc-field">
          <span className="otv-sc-field-label">{t.type}</span>
          <SelectDropdown ariaLabel={t.type} testId="declaration-type" value={type} disabled={busy}
            options={Object.keys(protocols).map(value => ({ value, label: t.types[value as ModelModality] }))}
            onValueChange={value => {
              if (value === type) return;
              setType(value as ModelModality);
              setProtocol(undefined);
              setImages('');
              setVideos('');
              setAudio('');
            }} />
        </div>
        <div className="otv-sc-field">
          <span className="otv-sc-field-label">{t.protocol}</span>
          <SelectDropdown ariaLabel={t.protocol} testId="declaration-protocol" value={protocol ?? ''} disabled={busy}
            options={[{ value: '', label: t.auto }, ...protocols[type].map(value => ({
              value, shortLabel: value, label: value + ' · ' + t.protocols[value],
            }))]}
            onValueChange={value => setProtocol(value ? value as CompatibleProtocol : undefined)} />
        </div>
        {showImages && limit(t.images, images, setImages)}
        {showVideos && limit(t.videos, videos, setVideos)}
        {showAudio && limit(t.audio, audio, setAudio)}
      </div>
      <div className="otv-sc-connection">{invalid ? t.invalid : protocol === 'sync-lipsync' ? t.syncHint : t.hint}</div>
      <div className="otv-sc-row-actions" style={{ justifyContent: 'flex-end' }}>
        {entry && <Button type="button" variant="secondary" size="sm" disabled={busy}
          data-testid="remove-declaration" onClick={() => onSave(others)}>{t.remove}</Button>}
        <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={onClose}>{app.cancel}</Button>
        <Button type="button" variant="primary" size="sm" disabled={!id || busy || invalid}
          data-testid="save-declaration" onClick={submit}>{app.save}</Button>
      </div>
    </>
  );
}

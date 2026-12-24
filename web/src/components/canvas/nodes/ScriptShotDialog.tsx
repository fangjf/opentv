import { use, useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { Button } from 'open-design-ui/button';
import type { ScriptShot } from '@shared/types';
import { PortalContainer } from '../../../productRoot';
import { ConfirmDialogStyles } from '../../common/ConfirmDialogStyles';
import { useI18n } from '../../../store/useI18n';
import { editShot, shotDialogue, shotDurationBounds, shotScene, validShot } from './scriptShotEdit';

interface Props {
  shot: ScriptShot;
  adding: boolean;
  conflict: boolean;
  story?: string;
  onSave: (shot: ScriptShot) => void;
  onCancel: () => void;
}

export function ScriptShotDialog({ shot, adding, conflict, story, onSave, onCancel }: Props) {
  const { app, scriptShots: copy } = useI18n();
  const [title, setTitle] = useState(shot.title);
  const [scene, setScene] = useState(shotScene(shot));
  const [camera, setCamera] = useState(shot.camera ?? '');
  const [duration, setDuration] = useState(String(shot.durationSec));
  const [dialogue, setDialogue] = useState(shotDialogue(shot));
  const [timingError, setTimingError] = useState(false);
  const durationSec = Number(duration);
  const originalSec = adding ? undefined : shot.durationSec;
  const valid = validShot(scene, dialogue, durationSec, originalSec);

  return (
    <Dialog.Root open onOpenChange={open => { if (!open) onCancel(); }}>
      <Dialog.Portal container={use(PortalContainer)}>
        <ConfirmDialogStyles />
        <Dialog.Backdrop className="otv-modal-backdrop otv-confirm-backdrop" />
        <Dialog.Viewport className="otv-confirm-viewport nodrag nopan nowheel">
          <Dialog.Popup className="otv-modal otv-confirm-dialog otv-shot-dialog">
            <div className="otv-modal-header">
              <Dialog.Title className="otv-modal-title">{adding ? copy.add : copy.edit} · #{shot.index}</Dialog.Title>
            </div>
            <form onSubmit={event => {
              event.preventDefault();
              event.stopPropagation();
              let next;
              try {
                next = editShot(shot, { title, scene, camera, durationSec, dialogue });
              } catch {
                setTimingError(true);
                return;
              }
              if (next) onSave(next);
            }}>
              <div className="otv-modal-body otv-confirm-body">
                {story && <details><summary>{copy.story}</summary><p>{story}</p></details>}
                <label>{copy.title}
                  <input className="otv-input" name="title" value={title} onChange={e => setTitle(e.target.value)} />
                </label>
                <label>{copy.scene}
                  <textarea className="otv-textarea" name="scene" rows={3} value={scene} onChange={e => setScene(e.target.value)} />
                </label>
                <div className="otv-shot-specs">
                  <label>{copy.camera}
                    <input className="otv-input" name="camera" value={camera} onChange={e => setCamera(e.target.value)} />
                  </label>
                  <label>{copy.duration}
                    <input className="otv-input" name="durationSec" type="number" {...shotDurationBounds(durationSec, originalSec)}
                      step="any" required value={duration}
                      onChange={e => { setDuration(e.target.value); setTimingError(false); }} />
                  </label>
                </div>
                <label>{copy.dialogue}
                  <textarea className="otv-textarea" name="dialogue" rows={2} value={dialogue}
                    onChange={e => { setDialogue(e.target.value); setTimingError(false); }} />
                </label>
                {(conflict || timingError) && (
                  <div className="otv-confirm-error" role="alert">{conflict ? copy.conflict : copy.timingError}</div>
                )}
              </div>
              <div className="otv-modal-footer">
                <Button type="button" variant="secondary" size="sm" onClick={onCancel}>{app.cancel}</Button>
                <Button type="submit" variant="primary" size="sm" disabled={!valid || conflict}>{app.save}</Button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

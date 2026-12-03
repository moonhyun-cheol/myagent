import { CaretDown, SlidersHorizontal, X } from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { MediaOptionSpec, PickerModel } from '../api/myAgentClient';
import {
  estimateMediaCost,
  initialMediaOptions,
  isFractional,
  optionLabel,
  validateValue,
  writeMediaOptions,
  type MediaOptionValues,
} from '../lib/mediaOptions';
import { useAnchoredOverlay } from '../lib/useAnchoredOverlay';

const valueText = (v: unknown) => (v === true ? '켬' : v === false ? '끔' : String(v));

/** A control is shown only when the contract leaves an actual choice. */
function hasChoice(spec: MediaOptionSpec): boolean {
  if (spec.type === 'enum') return (spec.values?.length ?? 0) > 1;
  if (spec.type === 'range') return spec.min === undefined || spec.max === undefined || spec.min < spec.max;
  return true;
}

export function MediaOptionsControl({ model, disabled }: { model: PickerModel; disabled?: boolean }) {
  const contract = model.media_options!;
  const [open, setOpen] = useState(false);
  const [state, setState] = useState(() => initialMediaOptions(model.id, contract));
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => { setState(initialMediaOptions(model.id, contract)); }, [model.id, contract]);
  useAnchoredOverlay({ open, anchorRef: triggerRef, overlayRef: panelRef, maxHeight: 420 });
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      const node = event.target as Node;
      if (!panelRef.current?.contains(node) && !triggerRef.current?.contains(node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setOpen(false); triggerRef.current?.focus(); }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  const specs = useMemo(() => contract.options.filter(hasChoice), [contract]);
  const update = (values: MediaOptionValues, interpret = state.interpret) => {
    const next = { values, interpret };
    setState({ ...next, carriedDropped: [] });
    writeMediaOptions(model.id, contract.kind, next);
  };
  const setValue = (spec: MediaOptionSpec, raw: string) => {
    const values = { ...state.values };
    const v = validateValue(spec, raw);
    if (v === undefined) delete values[spec.name];
    else values[spec.name] = v;
    update(values);
  };
  const effective = { ...(contract.defaults ?? {}), ...state.values };
  const estimate = estimateMediaCost(contract, effective);
  const chosen = Object.keys(state.values).length;

  return (
    <>
      <button ref={triggerRef} type="button" data-testid="chat-media-options-button" className="chat-setting-control"
        aria-haspopup="dialog" aria-expanded={open} disabled={disabled || !specs.length && !contract.options.length}
        onClick={() => setOpen((v) => !v)} title="이 모델이 받는 생성 옵션">
        <SlidersHorizontal size={14} aria-hidden="true" />
        <span>생성 옵션{chosen ? ` ${chosen}` : ''}{state.interpret ? ' · 문장 읽기' : ''}</span>
        <CaretDown size={12} aria-hidden="true" />
      </button>
      {open ? createPortal(
        <div ref={panelRef} role="dialog" aria-label="생성 옵션" data-testid="chat-media-options-panel" className="chat-policy-popover" tabIndex={-1}>
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-semibold text-text">{contract.kind === 'video' ? '동영상' : '이미지'} 생성 옵션</p>
            <button type="button" className="chat-setting-control chat-icon-control" aria-label="닫기" onClick={() => setOpen(false)}><X size={16} aria-hidden="true" /></button>
          </div>
          <p className="mt-1 text-[11px] leading-5 text-muted">
            이 모델이 공급사 목록에서 받는다고 밝힌 옵션만 보입니다. 고르지 않은 항목은 {contract.defaults && Object.keys(contract.defaults).length ? '표시된 기본값 또는 ' : ''}공급사 기본값을 따릅니다.
          </p>
          {state.carriedDropped.length ? (
            <p className="mt-2 text-[11px] leading-5 text-muted" data-testid="chat-media-options-dropped">
              이전 모델 옵션 중 이 모델이 받지 않는 값은 뺐습니다: {state.carriedDropped.join(', ')}
            </p>
          ) : null}
          <div className="mt-3 grid gap-2">
            {specs.map((spec) => {
              const current = state.values[spec.name];
              const def = contract.defaults?.[spec.name];
              const placeholder = def !== undefined ? `기본값 ${valueText(def)}` : '공급사 기본값';
              const id = `media-opt-${spec.name}`;
              return (
                <label key={spec.name} htmlFor={id} className="grid gap-1 text-xs text-text">
                  <span className="font-medium">{optionLabel(spec)}</span>
                  {spec.type === 'enum' || spec.type === 'boolean' ? (
                    <select id={id} data-option={spec.name} value={current === undefined ? '' : String(current)}
                      disabled={disabled} onChange={(e) => setValue(spec, e.target.value)}
                      className="w-full rounded-lg border border-line bg-panel px-2 py-1.5 text-sm">
                      <option value="">{placeholder}</option>
                      {(spec.type === 'boolean' ? [true, false] : spec.values ?? []).map((v) => (
                        <option key={String(v)} value={String(v)}>{valueText(v)}</option>
                      ))}
                    </select>
                  ) : (
                    <input id={id} data-option={spec.name} type={spec.type === 'text' ? 'text' : 'number'}
                      min={spec.min} max={spec.max} step={spec.type === 'text' ? undefined : isFractional(spec) ? 'any' : 1}
                      defaultValue={current === undefined ? '' : String(current)} key={`${model.id}-${String(current ?? '')}`}
                      placeholder={`${placeholder}${spec.min !== undefined || spec.max !== undefined ? ` · ${spec.min ?? ''}~${spec.max ?? ''}` : ''}`}
                      disabled={disabled} onBlur={(e) => setValue(spec, e.target.value)}
                      className="w-full rounded-lg border border-line bg-panel px-2 py-1.5 text-sm" />
                  )}
                </label>
              );
            })}
            {!specs.length ? <p className="text-xs text-muted">이 모델은 고를 수 있는 생성 옵션을 공개하지 않았습니다.</p> : null}
          </div>
          {contract.references?.max ? (
            <p className="mt-2 text-[11px] text-muted">참고 이미지: {contract.references.min}~{contract.references.max}개 첨부 가능</p>
          ) : null}
          <label className="mt-3 flex items-start gap-2 text-xs text-text">
            <input type="checkbox" data-testid="chat-media-options-interpret" checked={state.interpret} disabled={disabled}
              onChange={(e) => update(state.values, e.target.checked)} className="mt-0.5" />
            <span>문장에서 옵션 읽기<span className="block text-[11px] text-muted">예: 「세로로 8초」를 이 모델의 옵션으로 바꿔 적용합니다. 직접 고른 값이 우선이며, 소액의 추가 호출이 있습니다.</span></span>
          </label>
          <div className="mt-3 flex items-center justify-between gap-2">
            <p className="text-[11px] text-muted" data-testid="chat-media-options-estimate">
              {contract.kind === 'video' ? (estimate !== undefined ? `예상 비용 약 $${estimate.toFixed(3)} · 실제 청구는 결과에 표시` : '예상 비용: 생성 후 확정') : '비용은 결과에 표시됩니다'}
            </p>
            <button type="button" className="chat-setting-control text-xs" disabled={disabled || !chosen}
              data-testid="chat-media-options-reset" onClick={() => update({})}>초기화</button>
          </div>
        </div>,
        document.body,
      ) : null}
    </>
  );
}

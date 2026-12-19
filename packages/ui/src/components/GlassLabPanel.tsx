import { useState } from 'react';
import { Check, Copy, RotateCcw, Sliders, X } from 'lucide-react';
import type { FocalPhysicsSettings } from '../layout/focalPhysics.js';
import type { LiquidGlassSettings } from '../webgl/glassConfig.js';

export interface GlassLabPanelProps {
  open: boolean;
  glassSettings: LiquidGlassSettings;
  physicsSettings: FocalPhysicsSettings;
  onChangeGlass: (patch: Partial<LiquidGlassSettings>) => void;
  onChangePhysics: (patch: Partial<FocalPhysicsSettings>) => void;
  onResetDefaults: () => void;
  onCopyConfigJson: () => Promise<boolean>;
  onClose: () => void;
}

interface SliderRowProps {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  formatValue: (v: number) => string;
  onChange: (v: number) => void;
}

function SliderRow({
  id,
  label,
  value,
  min,
  max,
  step,
  formatValue,
  onChange,
}: SliderRowProps) {
  return (
    <div className="sg-lab-row">
      <div className="sg-lab-row-head">
        <label htmlFor={id} className="sg-lab-label">
          {label}
        </label>
        <output htmlFor={id} className="sg-lab-output">
          {formatValue(value)}
        </output>
      </div>
      <input
        id={id}
        type="range"
        className="sg-lab-slider"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.currentTarget.value))}
      />
    </div>
  );
}

export function GlassLabPanel({
  open,
  glassSettings,
  physicsSettings,
  onChangeGlass,
  onChangePhysics,
  onResetDefaults,
  onCopyConfigJson,
  onClose,
}: GlassLabPanelProps) {
  const [copied, setCopied] = useState(false);

  if (!open) return null;

  const handleCopy = async () => {
    const ok = await onCopyConfigJson();
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <aside
      className="sg-glass-lab"
      aria-label="Liquid Glass and Focal Physics Lab"
    >
      <div className="sg-glass-lab-header">
        <div className="sg-glass-lab-title">
          <Sliders size={13} aria-hidden="true" />
          <span>Glass &amp; Physics Lab</span>
        </div>
        <button
          type="button"
          className="sg-btn sg-btn-ghost"
          onClick={onClose}
          aria-label="Close Glass Lab"
          title="Close Glass Lab"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>

      <div className="sg-glass-lab-body">
        <div className="sg-lab-section">
          <div className="sg-lab-section-title">Meniscus Lens &amp; Dispersion</div>
          <SliderRow
            id="sg-lab-bezel"
            label="Bezel Width"
            value={glassSettings.bezelWidthPx}
            min={4}
            max={60}
            step={1}
            formatValue={(v) => `${Math.round(v)}px`}
            onChange={(v) => onChangeGlass({ bezelWidthPx: v })}
          />
          <SliderRow
            id="sg-lab-curvature"
            label="Lens Curvature"
            value={glassSettings.curvature}
            min={0.8}
            max={5.0}
            step={0.1}
            formatValue={(v) => v.toFixed(1)}
            onChange={(v) => onChangeGlass({ curvature: v })}
          />
          <SliderRow
            id="sg-lab-refraction"
            label="Refraction"
            value={glassSettings.refractionPx}
            min={0}
            max={30}
            step={0.5}
            formatValue={(v) => `${v.toFixed(1)}px`}
            onChange={(v) => onChangeGlass({ refractionPx: v })}
          />
          <SliderRow
            id="sg-lab-chroma"
            label="Chroma Dispersion"
            value={glassSettings.chroma}
            min={0}
            max={1.0}
            step={0.02}
            formatValue={(v) => v.toFixed(2)}
            onChange={(v) => onChangeGlass({ chroma: v })}
          />
        </div>

        <div className="sg-lab-section">
          <div className="sg-lab-section-title">Z-Tier Frost &amp; Rim Glow</div>
          <SliderRow
            id="sg-lab-expanded-frost"
            label="Expanded Frost (Z=1.0)"
            value={glassSettings.expandedFrost}
            min={0}
            max={0.85}
            step={0.02}
            formatValue={(v) => v.toFixed(2)}
            onChange={(v) => onChangeGlass({ expandedFrost: v })}
          />
          <SliderRow
            id="sg-lab-hover-frost"
            label="Hover Frost (Z=2.1)"
            value={glassSettings.hoverFrost}
            min={0}
            max={0.95}
            step={0.02}
            formatValue={(v) => v.toFixed(2)}
            onChange={(v) => onChangeGlass({ hoverFrost: v })}
          />
          <SliderRow
            id="sg-lab-selected-frost"
            label="Selected Frost (Z=2.0)"
            value={glassSettings.selectedFrost}
            min={0}
            max={0.95}
            step={0.02}
            formatValue={(v) => v.toFixed(2)}
            onChange={(v) => onChangeGlass({ selectedFrost: v })}
          />
          <SliderRow
            id="sg-lab-hover-glow"
            label="Hover Rim Glow"
            value={glassSettings.hoverBorderGlow}
            min={0}
            max={1.2}
            step={0.02}
            formatValue={(v) => v.toFixed(2)}
            onChange={(v) => onChangeGlass({ hoverBorderGlow: v })}
          />
          <SliderRow
            id="sg-lab-selected-glow"
            label="Selected Rim Glow"
            value={glassSettings.selectedBorderGlow}
            min={0}
            max={1.2}
            step={0.02}
            formatValue={(v) => v.toFixed(2)}
            onChange={(v) => onChangeGlass({ selectedBorderGlow: v })}
          />
        </div>

        <div className="sg-lab-section">
          <div className="sg-lab-section-title">Focal Mitosis Physics</div>
          <SliderRow
            id="sg-lab-split-trigger"
            label="Split Trigger Width"
            value={physicsSettings.splitTriggerPx}
            min={280}
            max={560}
            step={5}
            formatValue={(v) => `${Math.round(v)}px`}
            onChange={(v) => onChangePhysics({ splitTriggerPx: v })}
          />
          <SliderRow
            id="sg-lab-tension-damping"
            label="Tension Damping"
            value={physicsSettings.splitTensionDamping}
            min={0.1}
            max={0.9}
            step={0.02}
            formatValue={(v) => v.toFixed(2)}
            onChange={(v) => onChangePhysics({ splitTensionDamping: v })}
          />
          <SliderRow
            id="sg-lab-spring-damping"
            label="Split Spring Damping"
            value={physicsSettings.nodeSpringDamping}
            min={10}
            max={36}
            step={1}
            formatValue={(v) => `${Math.round(v)}`}
            onChange={(v) => onChangePhysics({ nodeSpringDamping: v })}
          />
          <SliderRow
            id="sg-lab-absorb-spring-damping"
            label="Recombine Damping"
            value={physicsSettings.absorbNodeSpringDamping}
            min={10}
            max={36}
            step={1}
            formatValue={(v) => `${Math.round(v)}`}
            onChange={(v) => onChangePhysics({ absorbNodeSpringDamping: v })}
          />
        </div>
      </div>

      <div className="sg-glass-lab-footer">
        <button
          type="button"
          className="sg-btn"
          onClick={onResetDefaults}
          title="Restore default Liquid Glass and physics tuning"
        >
          <RotateCcw size={12} aria-hidden="true" />
          Reset
        </button>
        <button
          type="button"
          className="sg-btn sg-btn-primary"
          onClick={() => void handleCopy()}
          title="Copy current Liquid Glass and physics JSON constants"
        >
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          {copied ? 'Copied!' : 'Copy JSON'}
        </button>
      </div>
    </aside>
  );
}

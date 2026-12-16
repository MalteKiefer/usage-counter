import { useT } from '../i18n.js';
import { formatDecimalInput, parseQuantity, quantityChoices } from '../lib/format.js';

export function QuantityHint({ value, unit, onChoose, disabled }) {
  const t = useT();
  if (value === '') return null;
  const choices = quantityChoices(value);
  if (choices) return (
    <label>
      {t('form.chooseAmount', { value })}
      <select value="" required disabled={disabled} onChange={(event) => onChoose(event.target.value)}>
        <option value="" disabled>{t('form.chooseValue')}</option>
        {choices.map(formatDecimalInput).map((text) => <option key={text} value={text}>{text} {unit}</option>)}
      </select>
    </label>
  );
  const amount = parseQuantity(value);
  return Number.isFinite(amount) && (
    <small className="muted" role="status">{t('form.amount', { value: formatDecimalInput(amount), unit })}</small>
  );
}

export default function QuantityField({ label, unit, value, onChange, children, water, ...props }) {
  return (
    <div className="quantity-field">
      <label>
        {label}
        <input type="text" inputMode="decimal" value={value} onChange={(event) => onChange(event.target.value)} {...props} />
        {children}
      </label>
      {!water && <QuantityHint value={value} unit={unit} onChoose={onChange} disabled={props.disabled} />}
    </div>
  );
}

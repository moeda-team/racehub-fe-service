"use client";

import {
  ChangeEvent,
  FormEvent,
  InputHTMLAttributes,
  PointerEvent as ReactPointerEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import dynamic from "next/dynamic";
import Button from "@/components/ui/Button";
import Alert from "@/components/ui/Alert";
import { formatNumberInput, normalizeNumberInput, parseNumberInput } from "@/lib/format";
import { api } from "@/lib/api";
import type { RegistrationAddonGroup, RegistrationField, UpsertRegistrationFieldRequest } from "@/lib/types.gen";

// Tiptap only runs in the browser and is the heaviest part of this form, so it
// loads in its own chunk. The placeholder reserves the height of an empty editor
// so the form barely moves. The description lives in form state, so saving
// before the editor appears keeps it.
const RichTextEditor = dynamic(() => import("@/components/RichTextEditor"), {
  ssr: false,
  loading: () => (
    <div className="field" aria-busy="true">
      <span className="field-label">Deskripsi</span>
      <div
        style={{
          minHeight: 197,
          padding: "12px 14px",
          border: "1px solid var(--color-line)",
          borderRadius: "var(--radius-sm)",
          backgroundColor: "var(--color-surface)",
          color: "var(--color-ink-3)",
        }}
      >
        Memuat editor…
      </div>
    </div>
  ),
});

export interface EventFormValues {
  name: string;
  description: string;
  location: string;
  event_date: string; // RFC3339 or ""
  event_type: string;
  master_age_threshold: number;
  refund_cutoff_date: string; // RFC3339 or ""
  registration_close_date: string; // RFC3339 or ""
  donation_enabled: boolean;
  refund_donation_on_cancel: boolean;
  platform_fee: number;
  color: string; // "#rrggbb" - card header color when no banner image
}

export interface RegistrationFieldPreview {
  id?: string;
  name: string;
  label: string;
  field_type: string;
  options: string;
  placeholder: string;
  required: boolean;
  sort_order: number;
}

interface EventFormProps {
  eventId?: string; // set when editing an existing event
  initial?: Partial<EventFormValues>;
  submitLabel: string;
  onSubmit: (values: EventFormValues) => Promise<void>;
  // Emits current values on every change - used for the live card preview.
  onChange?: (values: EventFormValues) => void;
}

const EVENT_TYPE_OPTIONS = [
  { value: "running", label: "Lari (running)" },
  { value: "cycling", label: "Gowes (cycling)" },
  { value: "seminar", label: "Seminar / Talkshow" },
  { value: "workshop", label: "Workshop" },
  { value: "concert", label: "Konser" },
  { value: "custom", label: "Custom / Lainnya" },
];

const FIELD_TYPE_OPTIONS = [
  { value: "text", label: "Teks pendek" },
  { value: "textarea", label: "Teks panjang" },
  { value: "number", label: "Angka" },
  { value: "email", label: "Email" },
  { value: "phone", label: "Nomor HP" },
  { value: "date", label: "Tanggal" },
  { value: "select", label: "Dropdown" },
  { value: "radio", label: "Pilihan (radio)" },
  { value: "checkbox", label: "Centang (checkbox)" },
];

const REGISTRATION_FIELD_SLUG_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

// LabeledInput reuses the design-system .field classes and forwards any input
// attribute (type, min, etc.) - Field only forwards a fixed prop subset.
interface LabeledInputProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  hint?: string;
  error?: string;
}

function LabeledInput({ label, hint, error, ...rest }: LabeledInputProps) {
  const id = useId();
  const onChange =
    rest.type === "number" && rest.onChange
      ? (e: ChangeEvent<HTMLInputElement>) => {
          const normalized = normalizeNumberInput(e.target.value);
          if (normalized !== e.target.value) e.target.value = normalized;
          rest.onChange!(e);
        }
      : rest.onChange;
  return (
    <div className="field">
      <label htmlFor={id} className="field-label">
        {label}
      </label>
      <input id={id} className="field-input" aria-invalid={!!error || undefined} {...rest} onChange={onChange} />
      {error ? (
        <span className="field-error" role="alert">
          {error}
        </span>
      ) : hint ? (
        <span className="field-hint">{hint}</span>
      ) : null}
    </div>
  );
}

// Convert an RFC3339 string to a value usable by <input type="datetime-local">.
function toLocalInput(rfc3339: string): string {
  if (!rfc3339) return "";
  const d = new Date(rfc3339);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Convert a datetime-local value to an RFC3339 string (UTC).
function toRFC3339(local: string): string {
  if (!local) return "";
  const d = new Date(local);
  if (Number.isNaN(d.getTime())) return "";
  return d.toISOString();
}

const toggleRow: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  padding: "10px 0",
};

// --- Registration Field Builder types ---
type FieldDraft = RegistrationFieldPreview & { clientKey: string };

function emptyDraft(sortOrder: number): FieldDraft {
  return {
    clientKey: crypto.randomUUID(),
    name: "",
    label: "",
    field_type: "text",
    options: "",
    placeholder: "",
    required: false,
    sort_order: sortOrder,
  };
}

// --- Registration Field Builder sub-component ---
interface FieldBuilderProps {
  eventId: string;
  fields: FieldDraft[];
  onChange: (fields: FieldDraft[]) => void;
}

function FieldBuilder({ eventId, fields, onChange }: FieldBuilderProps) {
  const [expanded, setExpanded] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [fieldNotice, setFieldNotice] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [orderDirty, setOrderDirty] = useState(false);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const dragSource = useRef<number | null>(null);
  const dragTarget = useRef<number | null>(null);
  const busy = isSaving;

  function updateField(index: number, patch: Partial<FieldDraft>) {
    const updated = fields.map((f, i) => (i === index ? { ...f, ...patch } : f));
    onChange(updated);
  }

  function addField() {
    onChange([...fields, emptyDraft(fields.length)]);
  }

  function reorderField(index: number, target: number) {
    if (target < 0 || target >= fields.length || target === index) return;
    const reordered = [...fields];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(target, 0, moved);
    onChange(reordered.map((field, position) => ({ ...field, sort_order: position })));
    setOrderDirty(true);
    setFieldError(null);
    setFieldNotice(null);
  }

  function moveField(index: number, direction: -1 | 1) {
    reorderField(index, index + direction);
  }

  function handleDragStart(event: ReactPointerEvent<HTMLButtonElement>, index: number) {
    if (busy || (event.pointerType === "mouse" && event.button !== 0)) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragSource.current = index;
    dragTarget.current = index;
    setDragOverIndex(index);
  }

  function handleDragMove(event: ReactPointerEvent<HTMLButtonElement>) {
    if (dragSource.current === null) return;
    const row = document
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>("[data-registration-field-index]");
    if (row) {
      dragTarget.current = Number(row.dataset.registrationFieldIndex);
      setDragOverIndex(dragTarget.current);
    }
  }

  function handleDragEnd() {
    if (dragSource.current !== null && dragTarget.current !== null) {
      reorderField(dragSource.current, dragTarget.current);
    }
    dragSource.current = null;
    dragTarget.current = null;
    setDragOverIndex(null);
  }

  function handleDragCancel() {
    dragSource.current = null;
    dragTarget.current = null;
    setDragOverIndex(null);
  }

  async function saveOrder() {
    if (fields.some((field) => !field.id)) {
      setFieldError("Simpan semua kolom baru sebelum menyimpan urutan.");
      return;
    }
    setFieldError(null);
    setFieldNotice(null);
    setIsSaving(true);
    try {
      // Read current server values so unsaved edits to a column are not saved here.
      const { data: savedFields } = await api.get<{ data: RegistrationField[] }>(
        `/api/v1/events/${eventId}/registration-fields`,
      );
      const byId = new Map(savedFields.map((field) => [field.id, field]));
      for (const [position, draft] of fields.entries()) {
        const saved = byId.get(draft.id!);
        if (!saved) throw new Error("Kolom berubah di server. Muat ulang halaman lalu coba lagi.");
        if (saved.sort_order === position) continue;
        await api.post(`/api/v1/events/${eventId}/registration-fields`, {
          id: saved.id,
          name: saved.name,
          label: saved.label,
          field_type: saved.field_type,
          options: saved.options,
          placeholder: saved.placeholder,
          required: saved.required,
          sort_order: position,
        } satisfies UpsertRegistrationFieldRequest);
      }
      setOrderDirty(false);
      setFieldNotice("Urutan pertanyaan berhasil disimpan.");
    } catch (err) {
      setFieldError(err instanceof Error ? err.message : "Urutan gagal disimpan. Coba lagi.");
    } finally {
      setIsSaving(false);
    }
  }

  function removeField(index: number) {
    onChange(fields.filter((_, i) => i !== index));
  }

  function slugError(name: string, index: number): string | null {
    const slug = name.trim();
    if (!slug) return null;
    if (!REGISTRATION_FIELD_SLUG_PATTERN.test(slug)) {
      return "Gunakan huruf kecil, angka, - atau _ (maks. 64 karakter; harus diawali huruf).";
    }
    if (fields.some((field, fieldIndex) => fieldIndex !== index && field.name.trim() === slug)) {
      return "Slug ini sudah digunakan pada kolom lain di event ini.";
    }
    return null;
  }

  async function saveField(index: number) {
    const f = fields[index];
    if (!f.name.trim() || !f.label.trim()) return;
    const invalidSlug = slugError(f.name, index);
    if (invalidSlug) {
      setFieldError(invalidSlug);
      return;
    }
    setFieldError(null);
    setFieldNotice(null);
    setIsSaving(true);
    const payload: UpsertRegistrationFieldRequest = {
      id: f.id,
      name: f.name.trim(),
      label: f.label.trim(),
      field_type: f.field_type,
      options: f.options,
      placeholder: f.placeholder,
      required: f.required,
      sort_order: index,
    };
    try {
      const res = await api.post<{ data: RegistrationField }>(`/api/v1/events/${eventId}/registration-fields`, payload);
      // Update with server-assigned id
      onChange(fields.map((prev, i) => (i === index ? { ...prev, id: res.data.id } : prev)));
      setFieldNotice("Kolom formulir berhasil disimpan.");
    } catch (err) {
      setFieldError(err instanceof Error ? err.message : "Kolom gagal disimpan.");
    } finally {
      setIsSaving(false);
    }
  }

  async function deleteField(index: number) {
    const f = fields[index];
    if (!f.id) {
      removeField(index);
      return;
    }
    setFieldError(null);
    setFieldNotice(null);
    setIsSaving(true);
    try {
      await api.delete(`/api/v1/events/${eventId}/registration-fields/${f.id}`);
      removeField(index);
      setFieldNotice("Kolom formulir berhasil dihapus.");
    } catch (err) {
      setFieldError(err instanceof Error ? err.message : "Kolom gagal dihapus.");
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <div
      style={{
        border: "1px solid var(--color-line)",
        borderRadius: "var(--radius-md)",
        overflow: "hidden",
      }}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          width: "100%",
          padding: "12px 16px",
          background: "var(--color-surface-2)",
          border: "none",
          cursor: "pointer",
          fontSize: 14,
          fontWeight: 600,
          color: "var(--color-ink)",
        }}
      >
        <span>Form Pendaftaran ({fields.length} kolom)</span>
        <span
          style={{
            transform: expanded ? "rotate(180deg)" : "rotate(0)",
            transition: "transform 0.2s",
          }}
        >
          ▾
        </span>
      </button>

      {expanded && (
        <div
          style={{
            padding: 16,
            display: "flex",
            flexDirection: "column",
            gap: 16,
          }}
        >
          {fieldError && <Alert variant="danger">{fieldError}</Alert>}
          {fieldNotice && <Alert variant="success">{fieldNotice}</Alert>}
          <p className="field-hint" style={{ margin: 0 }}>
            Slug: maks. 64 karakter, diawali huruf kecil; hanya a-z, angka, tanda hubung (
            <span style={{ fontFamily: "var(--font-mono)" }}>-</span>) atau garis bawah (
            <span style={{ fontFamily: "var(--font-mono)" }}>_</span>) (contoh:{" "}
            <span style={{ fontFamily: "var(--font-mono)" }}>shirt_size</span>).
          </p>
          {fields.length > 1 && (
            <p className="field-hint" style={{ margin: 0 }}>
              Seret pegangan pertanyaan atau gunakan tombol Naik/Turun, lalu simpan urutan.
            </p>
          )}
          {fields.length === 0 && (
            <p style={{ color: "var(--color-ink-2)", fontSize: 13 }}>
              Belum ada kolom tambahan. Klik &ldquo;Tambah Kolom&rdquo; di bawah.
            </p>
          )}
          {fields.map((f, i) => {
            const nameError = slugError(f.name, i);
            return (
              <div
                key={f.clientKey}
                data-registration-field-index={i}
                style={{
                  border: `1px solid ${dragOverIndex === i ? "var(--color-flame, #F5471D)" : "var(--color-line)"}`,
                  borderRadius: "var(--radius-sm)",
                  padding: 12,
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  background: "var(--color-surface)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <button
                      type="button"
                      aria-label={`Seret untuk mengurutkan pertanyaan ${f.label || i + 1}`}
                      title="Seret untuk mengubah urutan"
                      onPointerDown={(event) => handleDragStart(event, i)}
                      onPointerMove={handleDragMove}
                      onPointerUp={handleDragEnd}
                      onPointerCancel={handleDragCancel}
                      disabled={busy || fields.length < 2}
                      style={{
                        border: "1px solid var(--color-line)",
                        borderRadius: 6,
                        background: "var(--color-surface-2)",
                        padding: "4px 8px",
                        cursor: "grab",
                        touchAction: "none",
                        userSelect: "none",
                      }}
                    >
                      ⋮⋮
                    </button>
                    <span style={{ fontSize: 13, fontWeight: 600 }}>Pertanyaan {i + 1}</span>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => moveField(i, -1)}
                      disabled={busy || i === 0}
                      aria-label={`Naikkan pertanyaan ${f.label || i + 1}`}
                    >
                      Naik ↑
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => moveField(i, 1)}
                      disabled={busy || i === fields.length - 1}
                      aria-label={`Turunkan pertanyaan ${f.label || i + 1}`}
                    >
                      Turun ↓
                    </Button>
                  </div>
                </div>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "1fr 1fr",
                    gap: 8,
                  }}
                >
                  <div className="field">
                    <label className="field-label">Nama kolom (slug)</label>
                    <input
                      className="field-input"
                      value={f.name}
                      onChange={(e) => updateField(i, { name: e.target.value })}
                      placeholder="Contoh: jersey_size"
                      aria-invalid={!!nameError || undefined}
                    />
                    {nameError && <span className="field-error">{nameError}</span>}
                  </div>
                  <div className="field">
                    <label className="field-label">Label tampilan</label>
                    <input
                      className="field-input"
                      value={f.label}
                      onChange={(e) => updateField(i, { label: e.target.value })}
                      placeholder="Contoh: Ukuran Jersey"
                    />
                  </div>
                </div>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "1fr 1fr",
                    gap: 8,
                  }}
                >
                  <div className="field">
                    <label className="field-label">Tipe input</label>
                    <select
                      className="field-input"
                      value={f.field_type}
                      onChange={(e) => updateField(i, { field_type: e.target.value })}
                    >
                      {FIELD_TYPE_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label className="field-label">Placeholder</label>
                    <input
                      className="field-input"
                      value={f.placeholder}
                      onChange={(e) => updateField(i, { placeholder: e.target.value })}
                      placeholder="Contoh: Pilih ukuran"
                    />
                  </div>
                </div>
                {(f.field_type === "select" || f.field_type === "radio") && (
                  <div className="field">
                    <label className="field-label">Opsi (pisah dengan koma)</label>
                    <input
                      className="field-input"
                      value={f.options}
                      onChange={(e) => updateField(i, { options: e.target.value })}
                      placeholder="Contoh: S, M, L, XL"
                    />
                  </div>
                )}
                <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
                  <label
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      fontSize: 13,
                      cursor: "pointer",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={f.required}
                      onChange={(e) => updateField(i, { required: e.target.checked })}
                    />
                    Wajib diisi
                  </label>
                </div>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <Button type="button" variant="danger" size="sm" onClick={() => deleteField(i)} disabled={busy}>
                    {busy ? "Memproses…" : "Hapus"}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => saveField(i)}
                    disabled={busy || !f.name.trim() || !f.label.trim() || !!nameError}
                  >
                    {busy ? "Memproses…" : "Simpan"}
                  </Button>
                </div>
              </div>
            );
          })}
          <Button type="button" variant="secondary" size="sm" onClick={addField} disabled={busy}>
            + Tambah Kolom
          </Button>
          {orderDirty && (
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={saveOrder}
              disabled={busy || fields.some((field) => !field.id)}
            >
              {busy ? "Menyimpan…" : "Simpan Urutan"}
            </Button>
          )}
          {orderDirty && fields.some((field) => !field.id) && (
            <span className="field-hint">Simpan semua kolom baru terlebih dahulu untuk menyimpan urutan.</span>
          )}
        </div>
      )}
    </div>
  );
}

/** Registration-field configuration is deliberately separate from event details. */
export function RegistrationFieldsForm({
  eventId,
  onChange,
}: {
  eventId: string;
  onChange?: (fields: RegistrationFieldPreview[]) => void;
}) {
  const [fields, setFields] = useState<FieldDraft[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    api
      .get<{ data: RegistrationField[] }>(`/api/v1/events/${eventId}/registration-fields`)
      .then((res) => {
        setFields(
          res.data.map((field) => ({
            clientKey: field.id,
            id: field.id,
            name: field.name,
            label: field.label,
            field_type: field.field_type,
            options: field.options,
            placeholder: field.placeholder,
            required: field.required,
            sort_order: field.sort_order,
          })),
        );
      })
      .catch(() => {})
      .finally(() => setIsLoading(false));
  }, [eventId]);

  useEffect(() => {
    onChange?.(fields);
  }, [fields, onChange]);

  if (isLoading) {
    return <p style={{ color: "var(--color-ink-2)", fontSize: 13 }}>Memuat kolom…</p>;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <FieldBuilder eventId={eventId} fields={fields} onChange={setFields} />
    </div>
  );
}

type AddonOptionDraft = { key: string; name: string; price: string };
type AddonGroupDraft = { key: string; title: string; options: AddonOptionDraft[] };

function addonKey() {
  return `addon-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function RegistrationAddonsForm({
  eventId,
  onChange,
}: {
  eventId: string;
  onChange?: (groups: RegistrationAddonGroup[]) => void;
}) {
  const [groups, setGroups] = useState<AddonGroupDraft[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    api
      .get<{ data: { groups: RegistrationAddonGroup[] } }>(`/api/v1/events/${eventId}/addons`)
      .then(({ data }) =>
        setGroups(
          data.groups.map((group) => ({
            key: group.id,
            title: group.title,
            options: group.options.map((option) => ({
              key: option.id,
              name: option.name,
              price: String(option.price),
            })),
          })),
        ),
      )
      .catch(() => {
        setError("Gagal memuat custom add-ons.");
        setLoadFailed(true);
      })
      .finally(() => setIsLoading(false));
  }, [eventId]);

  useEffect(() => {
    onChange?.(
      groups.map((group) => ({
        id: group.key,
        title: group.title,
        options: group.options.map((option) => ({
          id: option.key,
          name: option.name,
          price: Number(option.price) || 0,
        })),
      })),
    );
  }, [groups, onChange]);

  function updateGroup(index: number, patch: Partial<AddonGroupDraft>) {
    setGroups((current) => current.map((group, i) => (i === index ? { ...group, ...patch } : group)));
  }

  function updateOption(groupIndex: number, optionIndex: number, patch: Partial<AddonOptionDraft>) {
    setGroups((current) =>
      current.map((group, i) =>
        i === groupIndex
          ? {
              ...group,
              options: group.options.map((option, j) => (j === optionIndex ? { ...option, ...patch } : option)),
            }
          : group,
      ),
    );
  }

  async function save() {
    setError(null);
    setNotice(null);
    for (const group of groups) {
      if (
        !group.title.trim() ||
        group.options.length === 0 ||
        group.options.some((o) => !o.name.trim() || !/^\d+$/.test(o.price) || !Number.isSafeInteger(Number(o.price)))
      ) {
        setError("Isi judul, minimal satu nama add-on, dan harga rupiah berupa angka nol atau lebih.");
        return;
      }
    }
    setIsSaving(true);
    try {
      const response = await api.put<{ data: { groups: RegistrationAddonGroup[] } }>(
        `/api/v1/events/${eventId}/addons`,
        {
          groups: groups.map((group) => ({
            title: group.title,
            options: group.options.map((option) => ({ name: option.name, price: Number(option.price) })),
          })),
        },
      );
      setGroups(
        response.data.groups.map((group) => ({
          key: group.id,
          title: group.title,
          options: group.options.map((option) => ({ key: option.id, name: option.name, price: String(option.price) })),
        })),
      );
      setNotice("Custom add-ons berhasil disimpan.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Custom add-ons gagal disimpan.");
    } finally {
      setIsSaving(false);
    }
  }

  if (isLoading) return <p style={{ color: "var(--color-ink-2)", fontSize: 13 }}>Memuat custom add-ons…</p>;
  if (loadFailed)
    return (
      <section style={{ border: "1px solid var(--color-line)", borderRadius: "var(--radius-md)", padding: 16 }}>
        <Alert variant="danger">{error}</Alert>
      </section>
    );

  return (
    <section
      style={{
        border: "1px solid var(--color-line)",
        borderRadius: "var(--radius-md)",
        padding: 16,
        display: "flex",
        flexDirection: "column",
        gap: 14,
      }}
    >
      <div>
        <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>Custom Add-ons</h3>
        <p className="field-hint" style={{ margin: "4px 0 0" }}>
          Peserta dapat memilih satu add-on atau melewati tiap judul. Harga ditambahkan ke harga pendaftaran.
        </p>
      </div>
      {error && <Alert variant="danger">{error}</Alert>}
      {notice && <Alert variant="success">{notice}</Alert>}
      {groups.map((group, groupIndex) => (
        <div
          key={group.key}
          style={{
            border: "1px solid var(--color-line)",
            borderRadius: "var(--radius-sm)",
            padding: 12,
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input
              className="field-input"
              aria-label={`Judul add-on ${groupIndex + 1}`}
              placeholder="Title"
              value={group.title}
              onChange={(e) => updateGroup(groupIndex, { title: e.target.value })}
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={isSaving}
              onClick={() => setGroups((current) => current.filter((_, i) => i !== groupIndex))}
            >
              Hapus judul
            </Button>
          </div>
          {group.options.map((option, optionIndex) => (
            <div
              key={option.key}
              style={{
                display: "grid",
                gridTemplateColumns: "minmax(0, 1fr) minmax(140px, 0.6fr) auto",
                gap: 8,
                alignItems: "center",
                paddingLeft: 12,
              }}
            >
              <input
                className="field-input"
                aria-label={`Nama add-on ${groupIndex + 1}.${optionIndex + 1}`}
                placeholder="Name Add-ons"
                value={option.name}
                onChange={(e) => updateOption(groupIndex, optionIndex, { name: e.target.value })}
              />
              <input
                className="field-input"
                aria-label={`Harga add-on ${groupIndex + 1}.${optionIndex + 1}`}
                inputMode="numeric"
                type="text"
                placeholder="Harga (Rp)"
                value={formatNumberInput(option.price)}
                onFocus={() => {
                  if (option.price === "0") updateOption(groupIndex, optionIndex, { price: "" });
                }}
                onBlur={(e) => {
                  if (e.currentTarget.value === "") updateOption(groupIndex, optionIndex, { price: "0" });
                }}
                onChange={(e) => updateOption(groupIndex, optionIndex, { price: parseNumberInput(e.target.value) })}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={isSaving}
                aria-label="Hapus add-on"
                onClick={() => updateGroup(groupIndex, { options: group.options.filter((_, i) => i !== optionIndex) })}
              >
                Hapus
              </Button>
            </div>
          ))}
          <div style={{ paddingLeft: 12 }}>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={isSaving}
              onClick={() =>
                updateGroup(groupIndex, { options: [...group.options, { key: addonKey(), name: "", price: "0" }] })
              }
            >
              + Tambah add-on
            </Button>
          </div>
        </div>
      ))}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        <Button
          type="button"
          variant="secondary"
          disabled={isSaving}
          onClick={() =>
            setGroups((current) => [
              ...current,
              { key: addonKey(), title: "", options: [{ key: addonKey(), name: "", price: "0" }] },
            ])
          }
        >
          + Tambah judul
        </Button>
        <Button type="button" variant="primary" disabled={isSaving} onClick={save}>
          {isSaving ? "Menyimpan…" : "Simpan add-ons"}
        </Button>
      </div>
    </section>
  );
}

// --- Main EventForm ---
export default function EventForm({
  eventId,
  initial,
  submitLabel,
  onSubmit,
  onChange,
}: EventFormProps) {
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [location, setLocation] = useState(initial?.location ?? "");
  const [eventDate, setEventDate] = useState(toLocalInput(initial?.event_date ?? ""));
  const [eventType, setEventType] = useState(initial?.event_type ?? "custom");
  const [refundCutoff, setRefundCutoff] = useState(toLocalInput(initial?.refund_cutoff_date ?? ""));
  const [regClose, setRegClose] = useState(toLocalInput(initial?.registration_close_date ?? ""));
  const [donationEnabled, setDonationEnabled] = useState(initial?.donation_enabled ?? false);
  const [refundDonationOnCancel, setRefundDonationOnCancel] = useState(initial?.refund_donation_on_cancel ?? false);
  const [platformFee, setPlatformFee] = useState(String(initial?.platform_fee ?? 5000));
  const [color, setColor] = useState(initial?.color || "#16303A");

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  function buildValues(): EventFormValues {
    return {
      name: name.trim(),
      description,
      location,
      event_date: toRFC3339(eventDate),
      event_type: eventType,
      master_age_threshold: 40,
      refund_cutoff_date: toRFC3339(refundCutoff),
      registration_close_date: toRFC3339(regClose),
      donation_enabled: donationEnabled,
      refund_donation_on_cancel: refundDonationOnCancel,
      platform_fee: Number(platformFee),
      color,
    };
  }

  // Notify the parent (live preview) whenever any field changes.
  const notifyChange = onChange;
  useEffect(() => {
    notifyChange?.(buildValues());
    // buildValues reads the values explicitly listed below; keeping that list
    // makes the preview update contract visible and avoids recreating it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    notifyChange,
    name,
    description,
    location,
    eventDate,
    eventType,
    refundCutoff,
    regClose,
    donationEnabled,
    refundDonationOnCancel,
    platformFee,
    color,
  ]);

  function validate(): boolean {
    const next: Record<string, string> = {};
    if (!name.trim()) next.name = "Nama event wajib diisi";
    if (!Number.isInteger(Number(platformFee)) || Number(platformFee) < 0) {
      next.platform_fee = "Platform Fee harus berupa nominal rupiah nol atau lebih";
    }
    setErrors(next);
    return Object.keys(next).length === 0;
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setServerError(null);
    if (!validate()) return;
    setIsSubmitting(true);
    try {
      await onSubmit(buildValues());
    } catch (err) {
      setServerError(err instanceof Error ? err.message : "Terjadi kesalahan. Coba lagi.");
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <form
      onSubmit={handleSubmit}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 16,
        maxWidth: 560,
      }}
    >
      {serverError && <Alert variant="danger">{serverError}</Alert>}

      <LabeledInput
        label="Nama Event"
        placeholder="Mis. Festival Kreatif 2026"
        value={name}
        onChange={(e) => setName(e.target.value)}
        error={errors.name}
        required
      />
      <RichTextEditor
        label="Deskripsi"
        value={description}
        onChange={setDescription}
        eventId={eventId}
        hint="Gunakan toolbar untuk format teks, tabel, dan gambar. Tampil di halaman detail event."
      />
      <LabeledInput
        label="Lokasi"
        placeholder="Mis. Jakarta"
        value={location}
        onChange={(e) => setLocation(e.target.value)}
      />
      <LabeledInput
        label="Tanggal Event"
        type="datetime-local"
        value={eventDate}
        onChange={(e) => setEventDate(e.target.value)}
      />

      <div className="field">
        <label htmlFor="event_type" className="field-label">
          Jenis Event
        </label>
        <select
          id="event_type"
          className="field-input"
          value={eventType}
          onChange={(e) => setEventType(e.target.value)}
        >
          {EVENT_TYPE_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <span className="field-hint">
          Kategori jarak bertoken 5K otomatis masuk Fun Run; kategori lain memakai kelas usia Open, Master, atau
          Master+.
        </span>
      </div>

      <LabeledInput
        label="Platform Fee (Rp)"
        type="number"
        min={0}
        step={1}
        value={platformFee}
        onChange={(e) => setPlatformFee(e.target.value)}
        error={errors.platform_fee}
        hint="Default Rp5.000 per transaksi. Isi 0 untuk membebaskan Platform Fee. Perubahan berlaku untuk pembayaran baru."
      />

      <div className="field">
        <label htmlFor="event_color" className="field-label">
          Warna Header Kartu
        </label>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <input
            id="event_color"
            type="color"
            value={color}
            onChange={(e) => setColor(e.target.value)}
            style={{
              width: 48,
              height: 36,
              padding: 2,
              border: "1px solid var(--color-line)",
              borderRadius: "var(--radius-xs)",
              cursor: "pointer",
              backgroundColor: "var(--color-surface)",
            }}
          />
          <span
            style={{
              fontFamily: "var(--font-mono)",
              fontSize: 13,
              color: "var(--color-ink-2)",
            }}
          >
            {color.toUpperCase()}
          </span>
        </div>
        <span className="field-hint">Dipakai sebagai warna header kartu event bila banner belum diunggah</span>
      </div>

      <LabeledInput
        label="Batas Akhir Refund"
        type="datetime-local"
        value={refundCutoff}
        onChange={(e) => setRefundCutoff(e.target.value)}
        hint="Refund ditolak setelah tanggal ini"
      />

      <LabeledInput
        label="Penutupan Pendaftaran"
        type="datetime-local"
        value={regClose}
        onChange={(e) => setRegClose(e.target.value)}
        hint={
          eventType === "running"
            ? "Nomor BIB hanya bisa dibuat setelah waktu ini. Kosong → pakai tanggal event."
            : "Pendaftaran peserta ditutup setelah waktu ini. Kosong → pakai tanggal event."
        }
      />

      <div style={toggleRow}>
        <input
          id="donation_enabled"
          type="checkbox"
          checked={donationEnabled}
          onChange={(e) => setDonationEnabled(e.target.checked)}
        />
        <label htmlFor="donation_enabled" style={{ fontSize: 14 }}>
          Aktifkan donasi (bebas fee, non-refundable)
        </label>
      </div>

      {donationEnabled && (
        <div style={toggleRow}>
          <input
            id="refund_donation_on_cancel"
            type="checkbox"
            checked={refundDonationOnCancel}
            onChange={(e) => setRefundDonationOnCancel(e.target.checked)}
          />
          <label htmlFor="refund_donation_on_cancel" style={{ fontSize: 14 }}>
            Kembalikan donasi jika event dibatalkan
          </label>
        </div>
      )}

      <Button type="submit" variant="primary" size="md" disabled={isSubmitting}>
        {isSubmitting ? "Menyimpan…" : submitLabel}
      </Button>
    </form>
  );
}

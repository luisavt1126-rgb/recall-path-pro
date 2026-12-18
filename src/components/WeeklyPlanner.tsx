import { useMemo, useState, type DragEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ChevronLeft, ChevronRight, GripVertical, Pencil, Search, Trash2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import {
  useDisciplines,
  useEvents,
  useSubjects,
  type AgendaEvent,
  type Discipline,
  type Subject,
} from "@/lib/data";
import { requireUserId, startSubjectCycle } from "@/lib/actions";
import { refreshSubjectPriority } from "@/lib/priorityEngine.service";
import { Panel, Empty, inputClass } from "@/components/bits";
import { addDays, isSameDay, startOfDay, startOfWeek, toDateInputValue } from "@/lib/format";

/* ------------------------------------------------------------------ */
/* Metadados guardados em events.notes (JSON), sem migração no banco.  */
/* ------------------------------------------------------------------ */

const QUESTION_KINDS = [
  { value: "lista", label: "Lista de exercícios" },
  { value: "avulsas", label: "Questões avulsas" },
  { value: "simulado", label: "Simulado completo" },
  { value: "simulado_picado", label: "Simulado picado" },
] as const;

const PRIORITIES = ["Alta", "Média", "Baixa"] as const;

type PlanMeta = {
  planner?: true;
  questions?: {
    kind: string;
    discipline_id: string | null;
    count: number;
    priority: string;
    deadline: string | null;
    done?: number;
    correct?: number;
  };
};

function readMeta(e: AgendaEvent): PlanMeta {
  if (!e.notes || !e.notes.startsWith("{")) return {};
  try {
    return JSON.parse(e.notes) as PlanMeta;
  } catch {
    return {};
  }
}

/* ------------------------------------------------------------------ */
/* Utilidades                                                           */
/* ------------------------------------------------------------------ */

const WEEKDAY_SHORT = ["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"];

const TAG_COLORS = [
  "bg-brand/15 text-brand",
  "bg-violet/15 text-violet",
  "bg-amber/20 text-amber",
  "bg-rose/15 text-rose",
  "bg-sage/20 text-sage",
];

function tagColor(id: string | null | undefined) {
  if (!id) return "bg-secondary text-muted-foreground";
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return TAG_COLORS[h % TAG_COLORS.length];
}

function hm(minutes: number) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h}h${String(m).padStart(2, "0")}`;
}

const dayKey = (d: Date) => toDateInputValue(d);

/** Horário-base de um dia: 08:00 + posição na lista (a ordem fica no starts_at). */
function slotIso(day: Date, position: number) {
  const d = startOfDay(day);
  d.setHours(8, 0, 0, 0);
  d.setMinutes(d.getMinutes() + position);
  return d.toISOString();
}

/* ------------------------------------------------------------------ */

export function WeeklyPlanner() {
  const qc = useQueryClient();
  const { data: events = [] } = useEvents();
  const { data: subjects = [] } = useSubjects();
  const { data: disciplines = [] } = useDisciplines();

  const today = startOfDay(new Date());
  const [weekOffset, setWeekOffset] = useState(0);
  const weekStart = addDays(startOfWeek(today), weekOffset * 7);
  const weekDays = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
  const [selected, setSelected] = useState<string>(dayKey(today));
  const selectedDate = new Date(`${selected}T12:00:00`);

  const disciplineById = useMemo(() => new Map(disciplines.map((d) => [d.id, d])), [disciplines]);
  const subjectById = useMemo(() => new Map(subjects.map((s) => [s.id, s])), [subjects]);

  const byDay = useMemo(() => {
    const map = new Map<string, AgendaEvent[]>();
    for (const e of events) {
      const k = dayKey(new Date(e.starts_at));
      const list = map.get(k) ?? [];
      list.push(e);
      map.set(k, list);
    }
    for (const list of map.values()) list.sort((a, b) => a.starts_at.localeCompare(b.starts_at));
    return map;
  }, [events]);

  const dayEvents = byDay.get(selected) ?? [];
  const dayMinutes = dayEvents.reduce((a, e) => a + (e.duration_min || 0), 0);

  const disciplineOf = (e: AgendaEvent): Discipline | undefined => {
    const meta = readMeta(e);
    const subj = e.subject_id ? subjectById.get(e.subject_id) : undefined;
    const did = subj?.discipline_id ?? meta.questions?.discipline_id ?? null;
    return did ? disciplineById.get(did) : undefined;
  };

  const invalidate = () => qc.invalidateQueries({ queryKey: ["events"] });

  /* ---------------- mutações ---------------- */

  const update = useMutation({
    mutationFn: async ({ id, patch }: { id: string; patch: Partial<AgendaEvent> }) => {
      const { error } = await supabase.from("events").update(patch).eq("id", id);
      if (error) throw error;
    },
    onSuccess: invalidate,
    onError: (e: Error) => toast.error(e.message),
  });

  const remove = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from("events").delete().eq("id", id);
      if (error) throw error;
    },
    onSuccess: invalidate,
    onError: (e: Error) => toast.error(e.message),
  });

  const insert = useMutation({
    mutationFn: async (input: {
      title: string;
      day: Date;
      duration: number;
      subject_id?: string | null;
      category?: string;
      meta?: PlanMeta | undefined;
    }) => {
      const userId = await requireUserId();
      const position = (byDay.get(dayKey(input.day)) ?? []).length;
      const { error } = await supabase.from("events").insert({
        user_id: userId,
        title: input.title,
        subject_id: input.subject_id ?? null,
        category: input.category ?? "estudar",
        starts_at: slotIso(input.day, position),
        duration_min: input.duration,
        status: "pendente",
        notes: JSON.stringify({ planner: true, ...input.meta }),
      });
      if (error) throw error;
    },
    onSuccess: invalidate,
    onError: (e: Error) => toast.error(e.message),
  });

  const complete = useMutation({
    mutationFn: async ({
      e,
      done,
      correct,
    }: {
      e: AgendaEvent;
      done?: number | undefined;
      correct?: number | undefined;
    }) => {
      const userId = await requireUserId();
      const meta = readMeta(e);
      if (meta.questions && done !== undefined && correct !== undefined && done > 0) {
        const disc = disciplineOf(e);
        const { error } = await supabase.from("question_logs").insert({
          user_id: userId,
          subject_id: e.subject_id,
          discipline_id: disc?.id ?? null,
          banca: QUESTION_KINDS.find((k) => k.value === meta.questions?.kind)?.label ?? null,
          total: done,
          correct,
          created_at: new Date().toISOString(),
        });
        if (error) throw error;
        meta.questions = { ...meta.questions, done, correct };
      }
      const { error } = await supabase
        .from("events")
        .update({ status: "concluido", notes: JSON.stringify(meta) })
        .eq("id", e.id);
      if (error) throw error;
      if (e.subject_id) {
        await startSubjectCycle(e.subject_id);
        await refreshSubjectPriority(userId, e.subject_id).catch(() => undefined);
      }
    },
    onSuccess: () => qc.invalidateQueries(),
    onError: (err: Error) => toast.error(err.message),
  });

  /* ---------------- arrastar ---------------- */

  const moveToDay = async (eventId: string, day: Date) => {
    const position = (byDay.get(dayKey(day)) ?? []).length;
    update.mutate({ id: eventId, patch: { starts_at: slotIso(day, position) } });
  };

  const reorder = async (draggedId: string, targetId: string) => {
    const list = [...dayEvents];
    const from = list.findIndex((e) => e.id === draggedId);
    const to = list.findIndex((e) => e.id === targetId);
    if (to < 0) return;
    if (from < 0) {
      // veio de outro dia: entra na posição do alvo
      const dragged = events.find((e) => e.id === draggedId);
      if (!dragged) return;
      list.splice(to, 0, dragged);
    } else {
      const [item] = list.splice(from, 1);
      if (item) list.splice(to, 0, item);
    }
    await Promise.all(
      list.map((e, i) =>
        supabase
          .from("events")
          .update({ starts_at: slotIso(selectedDate, i) })
          .eq("id", e.id),
      ),
    );
    invalidate();
  };

  const handleDrop = (ev: DragEvent, day: Date, targetId?: string) => {
    ev.preventDefault();
    const raw = ev.dataTransfer.getData("text/plain");
    const [kind, id] = raw.split(":");
    if (kind === "event" && id) {
      if (targetId && dayKey(day) === selected) void reorder(id, targetId);
      else void moveToDay(id, day);
    } else if (kind === "subject" && id) {
      const s = subjectById.get(id);
      if (s) insert.mutate({ title: s.name, day, duration: 0, subject_id: s.id });
    }
  };

  /* ---------------- resumo por matéria ---------------- */

  const weekSummary = useMemo(() => {
    const map = new Map<
      string,
      { id: string | null; name: string; minutes: number; count: number }
    >();
    for (const d of weekDays) {
      for (const e of byDay.get(dayKey(d)) ?? []) {
        const disc = disciplineOf(e);
        const key = disc?.id ?? "outros";
        const row = map.get(key) ?? {
          id: disc?.id ?? null,
          name: disc?.name ?? "Outras tarefas",
          minutes: 0,
          count: 0,
        };
        row.minutes += e.duration_min || 0;
        row.count += 1;
        map.set(key, row);
      }
    }
    return [...map.values()].sort((a, b) => b.minutes - a.minutes);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [byDay, weekStart.getTime(), subjectById, disciplineById]);

  const first = weekDays[0] ?? weekStart;
  const last = weekDays[6] ?? weekStart;
  const weekLabel = `${first.toLocaleDateString("pt-BR", { day: "2-digit", month: "short" })} – ${last.toLocaleDateString("pt-BR", { day: "2-digit", month: "short" })}`;

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
      <Panel className="min-w-0">
        {/* Abas da semana */}
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="font-display text-base font-semibold">Cronograma</h2>
          <div className="flex items-center gap-1 text-xs">
            <button
              className="rounded-lg border border-border p-1.5"
              onClick={() => setWeekOffset((w) => w - 1)}
              aria-label="Semana anterior"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              className="rounded-lg border border-border px-2 py-1"
              onClick={() => {
                setWeekOffset(0);
                setSelected(dayKey(today));
              }}
            >
              {weekOffset === 0 ? weekLabel : "Esta semana"}
            </button>
            <button
              className="rounded-lg border border-border p-1.5"
              onClick={() => setWeekOffset((w) => w + 1)}
              aria-label="Próxima semana"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1">
          {weekDays.map((d, i) => {
            const k = dayKey(d);
            const mins = (byDay.get(k) ?? []).reduce((a, e) => a + (e.duration_min || 0), 0);
            const count = (byDay.get(k) ?? []).length;
            const isSel = k === selected;
            const isToday = isSameDay(d, today);
            return (
              <button
                key={k}
                type="button"
                onClick={() => setSelected(k)}
                onDragOver={(ev) => ev.preventDefault()}
                onDrop={(ev) => handleDrop(ev, d)}
                className={`min-w-[68px] flex-1 rounded-xl border px-2 py-2 text-center transition-colors ${
                  isSel ? "border-foreground bg-secondary" : "border-border hover:bg-secondary/60"
                }`}
              >
                <p className={`text-xs font-semibold ${isToday ? "text-brand" : ""}`}>
                  {WEEKDAY_SHORT[i]}
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {String(d.getDate()).padStart(2, "0")}/{String(d.getMonth() + 1).padStart(2, "0")}
                </p>
                <p
                  className={`mt-0.5 text-[11px] ${count ? "font-semibold" : "text-muted-foreground"}`}
                >
                  {count ? (mins ? hm(mins) : `${count} item${count > 1 ? "s" : ""}`) : "livre"}
                </p>
              </button>
            );
          })}
        </div>

        {/* Cabeçalho do dia */}
        <div className="mt-4 flex items-center justify-between border-b border-border pb-2">
          <p className="text-sm font-semibold capitalize">
            {selectedDate.toLocaleDateString("pt-BR", {
              weekday: "long",
              day: "2-digit",
              month: "2-digit",
            })}
          </p>
          <p className="text-xs text-muted-foreground">
            {dayMinutes ? `${hm(dayMinutes)} no dia` : "sem duração"}
          </p>
        </div>

        {/* Lista do dia */}
        <div className="divide-y divide-border">
          {dayEvents.length === 0 && (
            <Empty>Dia livre. Adicione uma tarefa ou arraste um conteúdo da lista.</Empty>
          )}
          {dayEvents.map((e) => (
            <TaskRow
              key={e.id}
              event={e}
              discipline={disciplineOf(e)}
              onToggle={(done, correct) => {
                if (e.status === "concluido") {
                  update.mutate({ id: e.id, patch: { status: "pendente" } });
                } else {
                  complete.mutate({ e, done, correct });
                }
              }}
              onDuration={(min) => update.mutate({ id: e.id, patch: { duration_min: min } })}
              onSave={(title, date) => {
                const patch: Partial<AgendaEvent> = { title };
                if (date !== selected) {
                  const d = new Date(`${date}T12:00:00`);
                  patch.starts_at = slotIso(d, (byDay.get(date) ?? []).length);
                }
                update.mutate({ id: e.id, patch });
              }}
              onDelete={() => remove.mutate(e.id)}
              onDrop={(ev) => handleDrop(ev, selectedDate, e.id)}
            />
          ))}
        </div>

        <AddTaskForm
          disciplines={disciplines}
          day={selectedDate}
          busy={insert.isPending}
          onAdd={(input) => insert.mutate({ ...input, day: selectedDate })}
        />

        {/* Resumo da semana */}
        <div className="mt-5 border-t border-border pt-3">
          <p className="text-xs font-semibold">
            Por matéria nesta semana{" "}
            <span className="font-normal text-muted-foreground">
              (soma das durações planejadas)
            </span>
          </p>
          {weekSummary.length === 0 ? (
            <p className="mt-2 text-xs text-muted-foreground">Nada planejado ainda.</p>
          ) : (
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-2">
              {weekSummary.map((r) => (
                <span key={r.name} className="flex items-center gap-1.5 text-xs">
                  <span className={`rounded-md px-1.5 py-0.5 font-medium ${tagColor(r.id)}`}>
                    {r.name}
                  </span>
                  <span className="font-semibold">{hm(r.minutes)}</span>
                  <span className="text-muted-foreground">
                    {r.count} {r.count === 1 ? "item" : "itens"}
                  </span>
                </span>
              ))}
            </div>
          )}
        </div>
      </Panel>

      <ContentsToFit
        disciplines={disciplines}
        subjects={subjects}
        day={selectedDate}
        onAdd={(s) =>
          insert.mutate({ title: s.name, day: selectedDate, duration: 0, subject_id: s.id })
        }
      />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Linha de tarefa                                                      */
/* ------------------------------------------------------------------ */

function DurationInput({ value, onCommit }: { value: number; onCommit: (min: number) => void }) {
  const [h, setH] = useState(String(Math.floor(value / 60)).padStart(2, "0"));
  const [m, setM] = useState(String(value % 60).padStart(2, "0"));
  const commit = () => {
    const total = Math.max(0, (Number(h) || 0) * 60 + (Number(m) || 0));
    if (total !== value) onCommit(total);
  };
  const cls =
    "w-9 rounded-full border border-border bg-background py-1 text-center text-xs tabular-nums outline-none focus:ring-2 focus:ring-ring";
  return (
    <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
      <input
        className={cls}
        inputMode="numeric"
        value={h}
        onChange={(e) => setH(e.target.value.replace(/\D/g, "").slice(0, 2))}
        onBlur={commit}
        aria-label="Horas"
      />
      h
      <input
        className={cls}
        inputMode="numeric"
        value={m}
        onChange={(e) => setM(e.target.value.replace(/\D/g, "").slice(0, 2))}
        onBlur={commit}
        aria-label="Minutos"
      />
      min
    </div>
  );
}

function TaskRow({
  event,
  discipline,
  onToggle,
  onDuration,
  onSave,
  onDelete,
  onDrop,
}: {
  event: AgendaEvent;
  discipline: Discipline | undefined;
  onToggle: (done?: number, correct?: number) => void;
  onDuration: (min: number) => void;
  onSave: (title: string, date: string) => void;
  onDelete: () => void;
  onDrop: (ev: DragEvent) => void;
}) {
  const meta = readMeta(event);
  const q = meta.questions;
  const done = event.status === "concluido";
  const [asking, setAsking] = useState(false);
  const [qDone, setQDone] = useState(String(q?.count ?? ""));
  const [qCorrect, setQCorrect] = useState("");
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(event.title);
  const [date, setDate] = useState(toDateInputValue(new Date(event.starts_at)));

  const check = () => {
    if (!done && q) setAsking(true);
    else onToggle();
  };

  return (
    <div
      draggable
      onDragStart={(ev) => ev.dataTransfer.setData("text/plain", `event:${event.id}`)}
      onDragOver={(ev) => ev.preventDefault()}
      onDrop={onDrop}
      className="py-2.5"
    >
      <div className="flex items-center gap-2.5">
        <input
          type="checkbox"
          checked={done}
          onChange={check}
          className="h-5 w-5 shrink-0 cursor-pointer accent-[var(--brand)]"
          aria-label="Concluir"
        />
        <div
          className={`min-w-0 flex-1 text-sm ${done ? "text-muted-foreground line-through" : ""}`}
        >
          {discipline && (
            <span
              className={`mr-1.5 inline-block rounded-md px-1.5 py-0.5 text-xs font-medium no-underline ${tagColor(discipline.id)}`}
            >
              {discipline.name}
            </span>
          )}
          {event.title}
          {q && (
            <span className="ml-1.5 text-xs text-muted-foreground">
              · {q.count} questões · {q.priority}
              {q.deadline
                ? ` · até ${new Date(`${q.deadline}T12:00:00`).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })}`
                : ""}
              {q.done !== undefined ? ` · acertou ${q.correct}/${q.done}` : ""}
            </span>
          )}
        </div>
        <DurationInput value={event.duration_min} onCommit={onDuration} />
        <button
          onClick={() => setEditing((v) => !v)}
          className="hidden p-1 text-muted-foreground hover:text-foreground sm:block"
          aria-label="Editar"
        >
          <Pencil className="h-3.5 w-3.5" />
        </button>
        <button
          onClick={onDelete}
          className="p-1 text-muted-foreground hover:text-rose"
          aria-label="Apagar"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
        <GripVertical className="hidden h-4 w-4 shrink-0 cursor-grab text-muted-foreground sm:block" />
      </div>

      {/* No celular o lápis fica aqui embaixo, já que não dá para arrastar */}
      <button
        onClick={() => setEditing((v) => !v)}
        className="ml-7 mt-1 text-xs text-muted-foreground underline sm:hidden"
      >
        editar / mudar dia
      </button>

      {editing && (
        <div className="ml-7 mt-2 flex flex-wrap items-center gap-2">
          <input
            className={`${inputClass} max-w-xs flex-1`}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <input
            type="date"
            className={`${inputClass} w-40`}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
          <button
            className="rounded-lg bg-foreground px-3 py-2 text-xs font-medium text-background"
            onClick={() => {
              onSave(title.trim() || event.title, date);
              setEditing(false);
            }}
          >
            Salvar
          </button>
        </div>
      )}

      {asking && (
        <div className="ml-7 mt-2 flex flex-wrap items-end gap-2 rounded-lg bg-secondary/60 p-2 text-xs">
          <label>
            Quantas fez?
            <input
              className={`${inputClass} mt-1 w-20`}
              inputMode="numeric"
              value={qDone}
              onChange={(e) => setQDone(e.target.value)}
            />
          </label>
          <label>
            Quantas acertou?
            <input
              className={`${inputClass} mt-1 w-20`}
              inputMode="numeric"
              value={qCorrect}
              onChange={(e) => setQCorrect(e.target.value)}
            />
          </label>
          <button
            className="rounded-lg bg-foreground px-3 py-2 font-medium text-background"
            onClick={() => {
              const d = Number(qDone) || 0;
              const c = Math.min(d, Number(qCorrect) || 0);
              onToggle(d, c);
              setAsking(false);
            }}
          >
            Concluir
          </button>
          <button className="px-2 py-2 text-muted-foreground" onClick={() => setAsking(false)}>
            Cancelar
          </button>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Formulário "Adicionar nesse dia"                                    */
/* ------------------------------------------------------------------ */

function AddTaskForm({
  disciplines,
  day,
  busy,
  onAdd,
}: {
  disciplines: Discipline[];
  day: Date;
  busy: boolean;
  onAdd: (input: {
    title: string;
    duration: number;
    category: string;
    meta?: PlanMeta | undefined;
  }) => void;
}) {
  const [title, setTitle] = useState("");
  const [h, setH] = useState("00");
  const [m, setM] = useState("00");
  const [hasQ, setHasQ] = useState(false);
  const [kind, setKind] = useState<string>("lista");
  const [disc, setDisc] = useState("");
  const [count, setCount] = useState("");
  const [priority, setPriority] = useState<string>("Alta");
  const [deadline, setDeadline] = useState("");

  const submit = () => {
    if (!title.trim()) {
      toast.error("Escreve o nome da tarefa");
      return;
    }
    const duration = (Number(h) || 0) * 60 + (Number(m) || 0);
    onAdd({
      title: title.trim(),
      duration,
      category: hasQ ? "questoes" : "estudar",
      meta: hasQ
        ? {
            questions: {
              kind,
              discipline_id: disc || null,
              count: Number(count) || 0,
              priority,
              deadline: deadline || null,
            },
          }
        : undefined,
    });
    setTitle("");
    setH("00");
    setM("00");
    setHasQ(false);
    setCount("");
    setDeadline("");
  };

  const pill =
    "w-11 rounded-full border border-border bg-background py-2 text-center text-sm tabular-nums outline-none focus:ring-2 focus:ring-ring";
  const dayLabel = day.toLocaleDateString("pt-BR", {
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
  });

  return (
    <div className="mt-4 rounded-xl border border-border p-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="min-w-[180px] flex-1 text-xs font-medium">
          Adicionar nesse dia
          <input
            className={`${inputClass} mt-1`}
            placeholder="Ex.: lista de transcrição, simulado, Anki…"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && submit()}
          />
        </label>
        <div className="text-xs font-medium">
          Duração
          <div className="mt-1 flex items-center gap-1 text-muted-foreground">
            <input
              className={pill}
              inputMode="numeric"
              value={h}
              onChange={(e) => setH(e.target.value.replace(/\D/g, "").slice(0, 2))}
              aria-label="Horas"
            />
            h
            <input
              className={pill}
              inputMode="numeric"
              value={m}
              onChange={(e) => setM(e.target.value.replace(/\D/g, "").slice(0, 2))}
              aria-label="Minutos"
            />
            min
          </div>
        </div>
      </div>

      <label className="mt-3 flex items-center gap-2 text-sm font-medium">
        <input
          type="checkbox"
          checked={hasQ}
          onChange={(e) => setHasQ(e.target.checked)}
          className="h-4 w-4 accent-[var(--brand)]"
        />
        Esse registro tem questões?
      </label>

      {hasQ && (
        <div className="mt-3 space-y-3 rounded-lg bg-secondary/50 p-3">
          <div>
            <p className="text-xs font-semibold">Que tipo?</p>
            <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1.5">
              {QUESTION_KINDS.map((k) => (
                <label key={k.value} className="flex items-center gap-1.5 text-sm">
                  <input
                    type="radio"
                    name="qkind"
                    checked={kind === k.value}
                    onChange={() => setKind(k.value)}
                    className="accent-[var(--brand)]"
                  />
                  {k.label}
                </label>
              ))}
            </div>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            <label className="text-xs font-medium">
              Especialidade
              <select
                className={`${inputClass} mt-1`}
                value={disc}
                onChange={(e) => setDisc(e.target.value)}
              >
                <option value="">—</option>
                {disciplines.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs font-medium">
              Nº de questões
              <input
                className={`${inputClass} mt-1`}
                inputMode="numeric"
                value={count}
                onChange={(e) => setCount(e.target.value.replace(/\D/g, ""))}
              />
            </label>
            <label className="text-xs font-medium">
              Prioridade
              <select
                className={`${inputClass} mt-1`}
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
              >
                {PRIORITIES.map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
            </label>
            <label className="text-xs font-medium">
              Prazo final
              <input
                type="date"
                className={`${inputClass} mt-1`}
                value={deadline}
                onChange={(e) => setDeadline(e.target.value)}
              />
            </label>
          </div>
          <p className="text-xs text-muted-foreground">
            Começa em {dayLabel}. Quando você der check, eu pergunto quantas fez e quantas acertou,
            e isso vai para <span className="font-semibold text-foreground">Questões</span>.
          </p>
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          disabled={busy}
          onClick={submit}
          className="rounded-full bg-foreground px-4 py-2 text-sm font-semibold text-background disabled:opacity-60"
        >
          Adicionar
        </button>
        <p className="flex-1 text-xs text-muted-foreground">
          Para levar uma tarefa para outro dia, arraste pela alça até a aba do dia (ou use editar,
          no celular).
        </p>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Coluna "Conteúdos pra encaixar"                                     */
/* ------------------------------------------------------------------ */

function ContentsToFit({
  disciplines,
  subjects,
  day,
  onAdd,
}: {
  disciplines: Discipline[];
  subjects: Subject[];
  day: Date;
  onAdd: (s: { id: string; name: string }) => void;
}) {
  const [disc, setDisc] = useState("");
  const [q, setQ] = useState("");
  const [onlyNew, setOnlyNew] = useState(true);
  const [open, setOpen] = useState(true);

  const list = subjects
    .filter((s) => !s.parent_id)
    .filter((s) => (disc ? s.discipline_id === disc : true))
    .filter((s) => (onlyNew ? !s.first_studied_at : true))
    .filter((s) => (q.trim() ? s.name.toLowerCase().includes(q.trim().toLowerCase()) : true))
    .slice(0, 80);

  const discName = new Map(disciplines.map((d) => [d.id, d.name]));
  const dayLabel = day.toLocaleDateString("pt-BR", {
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
  });

  return (
    <Panel className="h-fit p-4 lg:sticky lg:top-4">
      <button
        className="flex w-full items-center justify-between text-sm font-semibold"
        onClick={() => setOpen((v) => !v)}
      >
        Conteúdos pra encaixar
        <ChevronRight
          className={`h-4 w-4 text-muted-foreground transition-transform ${open ? "rotate-90" : ""}`}
        />
      </button>
      {open && (
        <div className="mt-3 space-y-2">
          <select className={inputClass} value={disc} onChange={(e) => setDisc(e.target.value)}>
            <option value="">Todas as especialidades</option>
            {disciplines.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <input
              className={`${inputClass} pl-8`}
              placeholder="Buscar assunto"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={onlyNew}
              onChange={(e) => setOnlyNew(e.target.checked)}
              className="accent-[var(--brand)]"
            />
            Só o que ainda não estudei
          </label>
          <div className="max-h-[420px] divide-y divide-border overflow-y-auto">
            {list.length === 0 && (
              <p className="py-4 text-center text-xs text-muted-foreground">Nada aqui.</p>
            )}
            {list.map((s) => (
              <button
                key={s.id}
                draggable
                onDragStart={(ev) => ev.dataTransfer.setData("text/plain", `subject:${s.id}`)}
                onClick={() => onAdd(s)}
                className="flex w-full items-start gap-2 py-2 text-left text-xs hover:bg-secondary/60"
                title={`Adicionar em ${dayLabel}`}
              >
                <GripVertical className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span
                  className={`shrink-0 rounded-md px-1.5 py-0.5 font-medium ${tagColor(s.discipline_id)}`}
                >
                  {discName.get(s.discipline_id) ?? "—"}
                </span>
                <span className="min-w-0 flex-1">{s.name}</span>
              </button>
            ))}
          </div>
          <p className="text-[11px] text-muted-foreground">
            Toque num assunto para colocar em {dayLabel}, ou arraste até a aba de outro dia. A
            duração você ajusta depois.
          </p>
        </div>
      )}
    </Panel>
  );
}

import { entities, type Project } from "../project/src/model.ts";

export function patternAudition(project: Project, patternId: string, tick = 0): Project {
  const pattern = project.patterns.find(item => item.id === patternId);
  if (!pattern) throw new Error("Pattern is unavailable.");
  if (!Number.isSafeInteger(tick) || tick < 0 || tick >= project.end) throw new Error("Pattern tempo position is outside the song.");
  const tempo = project.tempo.findLast(item => item.tick <= tick)!;
  const meter = project.meter.findLast(item => item.tick <= tick)!;
  const existing = entities(project);
  const unused = (prefix: string) => {
    let index = 0;
    while (existing.has(prefix + index)) index++;
    return prefix + index;
  };
  const laneId = project.lanes[0]?.id ?? unused("auditionLane");
  return {
    ...project, end: pattern.length, tempo: [{ ...tempo, tick: 0 }], meter: [{ ...meter, tick: 0 }],
    sections: [], loop: { enabled: false, start: 0, end: pattern.length },
    lanes: project.lanes.length ? project.lanes : [{ id: laneId, name: "Pattern audition" }],
    placements: [{ id: unused("auditionPlacement"), laneId, kind: "pattern", contentId: patternId,
      start: 0, duration: pattern.length, offset: 0 }],
  };
}

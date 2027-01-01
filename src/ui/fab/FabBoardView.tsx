import {type PointerEvent, useCallback, useEffect, useLayoutEffect, useRef, useState} from "react";
import type {FabPoint, FabPreviewLayer} from "../../board-render";
import type {FabProblem} from "../../features/fab/project-preview";
import {fabBounds, type FabViewBox, fitFabView, zoomFabView} from "../../features/fab/preview-geometry";
import {Icon} from "../components/Icon";
import {FabLayerShapes} from "./FabLayerShapes";

// The preview's board: the layers as SVG, panned by dragging and zoomed with the wheel (or the buttons), in
// millimetres. The SVG's Y points down and the files' up, so a point is [x, -y] in the SVG and the file's
// [x, y] everywhere else: this component converts at the pointer and nowhere else.

const DRAG_PX = 4;
const MARKER_PX = 9;
const WHEEL_FACTOR = 0.0018;
const BUTTON_ZOOM = 1.5;
const PROBLEM_VIEW_MM = 14;

interface Props {
  // The layers shown, in drawing order.
  layers: FabPreviewLayer[];
  // Every layer the files have: the view fits those.
  all: FabPreviewLayer[];
  // Fits the view again whenever it changes.
  fitKey: string;
  problems: FabProblem[];
  // A problem to show closely: the view moves there when `key` changes.
  focus?: {at: FabPoint; key: number};
  // The measured points (none, the first, or both ends).
  measure: FabPoint[];
  onClick: (at: FabPoint, reachMm: number) => void;
  onHover: (at: FabPoint | undefined) => void;
}

export function FabBoardView({layers, all, fitKey, problems, focus, measure, onClick, onHover}: Props) {
  const svg = useRef<SVGSVGElement>(null);
  const fit = useRef<FabViewBox>(fitFabView());
  const [view, setView] = useState<FabViewBox>(fit.current);
  const [size, setSize] = useState({width: 1, height: 1});
  const current = useRef(view);
  current.current = view;
  const drag = useRef<{x: number; y: number; view: FabViewBox; moved: boolean} | undefined>(undefined);
  const pxPerMm = Math.min(size.width / view.width, size.height / view.height);

  useLayoutEffect(() => {
    fit.current = fitFabView(fabBounds(all));
    setView(fit.current);
    // Only a different set of files, or the first layers of the live preview, moves the view: its later changes leave it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitKey]);

  useEffect(() => {
    const element = svg.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setSize({width: Math.max(1, entry.contentRect.width), height: Math.max(1, entry.contentRect.height)}));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!focus) return;
    const width = Math.min(current.current.width, PROBLEM_VIEW_MM);
    const height = current.current.height * width / current.current.width;
    setView({x: focus.at[0] - width / 2, y: -focus.at[1] - height / 2, width, height});
    // Only a new problem moves the view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.key]);

  // The SVG's own coordinates at a pointer: the view fills the box as large as fits, centred.
  const toSvg = useCallback((box: DOMRect, clientX: number, clientY: number): FabPoint => {
    const {x, y, width, height} = current.current;
    const scale = Math.min(box.width / width, box.height / height);
    return [x + (clientX - box.left - (box.width - width * scale) / 2) / scale, y + (clientY - box.top - (box.height - height * scale) / 2) / scale];
  }, []);
  const toMm = (e: PointerEvent): FabPoint => {
    const [x, y] = toSvg(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
    return [x, -y];
  };

  // React's wheel listener is passive, which can't stop the page scrolling.
  useEffect(() => {
    const element = svg.current;
    if (!element) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      setView(zoomFabView(current.current, fit.current, toSvg(element.getBoundingClientRect(), e.clientX, e.clientY), Math.exp(e.deltaY * WHEEL_FACTOR)));
    };
    element.addEventListener("wheel", onWheel, {passive: false});
    return () => element.removeEventListener("wheel", onWheel);
  }, [toSvg]);

  const zoomBy = (factor: number) => setView(zoomFabView(view, fit.current, [view.x + view.width / 2, view.y + view.height / 2], factor));

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = {x: e.clientX, y: e.clientY, view, moved: false};
  };
  const onPointerMove = (e: PointerEvent) => {
    onHover(toMm(e));
    const start = drag.current;
    if (!start) return;
    const dx = e.clientX - start.x, dy = e.clientY - start.y;
    if (!start.moved && Math.hypot(dx, dy) < DRAG_PX) return;
    start.moved = true;
    setView({...start.view, x: start.view.x - dx / pxPerMm, y: start.view.y - dy / pxPerMm});
  };
  const onPointerUp = (e: PointerEvent) => {
    const start = drag.current;
    drag.current = undefined;
    if (start && !start.moved) onClick(toMm(e), DRAG_PX / pxPerMm);
  };

  const marker = MARKER_PX / pxPerMm;
  return (
    <div className="fab-stage">
      <svg ref={svg} className="fab-svg" viewBox={`${view.x} ${view.y} ${view.width} ${view.height}`} preserveAspectRatio="xMidYMid meet"
        role="img" aria-label="The board's fabrication layers"
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerLeave={() => onHover(undefined)}
        onPointerCancel={() => {
          drag.current = undefined;
        }}>
        {layers.map(layer => <FabLayerShapes key={layer.name} layer={layer}/>)}
        {problems.map((problem, i) => (
          <circle key={i} className={`fab-problem is-${problem.level}`} cx={problem.at[0]} cy={-problem.at[1]} r={marker} vectorEffect="non-scaling-stroke">
            <title>{problem.title}</title>
          </circle>
        ))}
        {measure.length === 2 && <line className="fab-measure" x1={measure[0][0]} y1={-measure[0][1]} x2={measure[1][0]} y2={-measure[1][1]} vectorEffect="non-scaling-stroke"/>}
        {measure.map(([x, y], i) => <circle key={i} className="fab-measure-end" cx={x} cy={-y} r={marker / 3} vectorEffect="non-scaling-stroke"/>)}
      </svg>
      <div className="fab-zoom" role="group" aria-label="Zoom">
        <button type="button" className="btn btn-quiet" aria-label="Zoom in" title="Zoom in" onClick={() => zoomBy(1 / BUTTON_ZOOM)}><Icon name="zoom-in"/></button>
        <button type="button" className="btn btn-quiet" aria-label="Zoom out" title="Zoom out" onClick={() => zoomBy(BUTTON_ZOOM)}><Icon name="zoom-out"/></button>
        <button type="button" className="btn btn-quiet" title="Fit the whole board" onClick={() => setView(fit.current)}>Fit</button>
        <span className="fab-scale" title="How large the board is drawn">{Math.round(pxPerMm * 10) / 10} px/mm</span>
      </div>
    </div>
  );
}

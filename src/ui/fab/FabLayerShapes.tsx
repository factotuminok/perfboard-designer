import {memo, useId, useMemo} from "react";
import type {FabPreviewLayer} from "../../board-render";
import {fabBounds} from "../../features/fab/preview-geometry";
import {markRuns, type MarkRun} from "../../features/fab/preview-paths";

// One layer of the preview as SVG, in the files' millimetres with Y negated (preview-paths.ts). Its colour
// is the group's text colour (fab-preview.css, by kind and side). A layer with clear marks (%LPC%) is
// drawn through a mask, so they cut what was drawn before them instead of being painted in the background's colour.

function Run({run, color}: {run: MarkRun; color: string}) {
  return (
    <>
      {run.fill && <path d={run.fill} fill={color} stroke="none"/>}
      {run.regions && <path d={run.regions} fill={color} fillRule="evenodd" stroke="none"/>}
      {run.strokes.map(stroke => (
        <path key={`${stroke.cap}${stroke.width}`} d={stroke.d} fill="none" stroke={color} strokeWidth={stroke.width} strokeLinecap={stroke.cap} strokeLinejoin="round"/>
      ))}
    </>
  );
}

export const FabLayerShapes = memo(function FabLayerShapes({layer}: {layer: FabPreviewLayer}) {
  const maskId = `fab-mask-${useId().replace(/\W/g, "")}`;
  const runs = useMemo(() => markRuns(layer.marks), [layer]);
  const className = `fab-layer fab-${layer.kind} fab-${layer.side}`;
  if (runs.every(run => run.dark)) {
    return <g className={className}>{runs.map((run, i) => <Run key={i} run={run} color="currentColor"/>)}</g>;
  }
  const bounds = fabBounds([layer]);
  const x = (bounds?.left ?? 0) - 10, y = -(bounds?.top ?? 0) - 10;
  const width = (bounds ? bounds.right - bounds.left : 0) + 20, height = (bounds ? bounds.top - bounds.bottom : 0) + 20;
  return (
    <g className={className}>
      <mask id={maskId} maskUnits="userSpaceOnUse" x={x} y={y} width={width} height={height}>
        <rect x={x} y={y} width={width} height={height} fill="black"/>
        {runs.map((run, i) => <Run key={i} run={run} color={run.dark ? "white" : "black"}/>)}
      </mask>
      <rect x={x} y={y} width={width} height={height} fill="currentColor" mask={`url(#${maskId})`}/>
    </g>
  );
});

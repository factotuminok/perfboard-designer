export {cornerHole, cornerName} from "../../src/project-file/mounting-holes";
export {mountingChoices, boardMountings, DIP_MOUNTINGS} from "../../src/project-file/mounting";
// Everything this server takes from the editor (../../src): its project file format, parts
// definitions, the shared code that reads a board (pins, nets, wire crossings, share links), the
// board renderer and the autorouter.
// The only file here that imports the editor's source, so the dependency is one-way and in one
// place: the editor never imports the server. Only pure modules (no DOM, no editor state) belong
// here; esbuild bundles them into dist/server.js.

export {GRID_PITCH_PX, type GridPos} from "../../src/project-file/grid";
export {
  fileVersionFor, PROJECT_FILE_VERSION, type ProjectFile, type Rotation, type SavedAdvancedComponent, type SavedCustomIc, type SavedIc,
  type SavedWire, type SolderedBoardType,
} from "../../src/project-file/project-file";
export {DEFAULT_PERFBOARD_GRID} from "../../src/project-file/board-size";
export {BOARD_COLORS, BOARD_PRESETS, DEFAULT_APPEARANCES, readAppearance, type BoardAppearance} from "../../src/project-file/board-appearance";
export {holesAlong, isSolderPath, isTrace, solderPathHoles, wireLegs, wirePoints} from "../../src/project-file/wire-path";
export {copperOnBoard} from "../../src/project-file/pcb/pcb-board";
export {hasVia, toggledVia, topCopperLost, withPcbSetup} from "../../src/project-file/pcb/pcb-setup";
export {mmToMil, readTraceWidth, type PcbRules} from "../../src/project-file/pcb/rules";
export {NEW_WIRE_WIDTH, WIRE_GAUGES} from "../../src/project-file/wire-gauge";
import {ProjectFileError, readProjectFile as readAnyProjectFile} from "../../src/project-file/read-project-file";
import {LAYOUT_KINDS, hasLayout, layoutProject as buildOf} from "../../src/project-file/layouts";
import {partPins as pinsOfParts} from "../../src/project-file/pin-positions";
import type {ProjectFile as AnyProjectFile} from "../../src/project-file/project-file";
import {boardsLimited, boardTooBig, chipsTooLarge, partsTooCrowded, wiresTooCrowded} from "./board-limit";
export {ProjectFileError};
export {MAX_BOARD_SIDE, readCustomPart} from "../../src/project-file/read-project-file";

export class BoardTooBigError extends ProjectFileError {}

// Why a board that's been read is too much to work on, each build of it and its schematic.
function tooCrowded(project: AnyProjectFile): string | undefined {
  for (const kind of LAYOUT_KINDS) {
    if (kind !== "board" && !hasLayout(project, kind)) continue;
    const build = kind === "board" ? project : buildOf(project, kind);
    const refusal = wiresTooCrowded(build.wires) ?? chipsTooLarge(build.placedIcs) ?? partsTooCrowded(pinsOfParts(build));
    if (refusal) return refusal;
  }
  return project.schematic && wiresTooCrowded(project.schematic.wires);
}

// Every board the server reads comes through here, so here is where one too big is turned away.
export const readProjectFile: typeof readAnyProjectFile = raw => {
  const tooBig = boardTooBig(raw);
  if (tooBig) throw new BoardTooBigError(tooBig);
  const read = readAnyProjectFile(raw);
  const crowded = boardsLimited() ? tooCrowded(read.project) : undefined;
  if (crowded) throw new BoardTooBigError(crowded);
  return read;
};

// Why this file is refused for its size, for one that's passed on without being used otherwise.
export function boardRefusal(raw: unknown): string | undefined {
  if (!boardsLimited()) return undefined;
  try {
    readProjectFile(raw);
  } catch (error) {
    if (error instanceof BoardTooBigError) return error.message;
  }
  return undefined;
}
export {BoardRefs, isValidRef, type PartKind} from "../../src/project-file/part-refs";
export {isModuleCategory, isModulePart} from "../../src/parts/ic-package";
export {type Box, partPins, type PartPins, type PlacedPin} from "../../src/project-file/pin-positions";
export {
  boardPins, comparePins, computeNets, isPowerNet, type Net, type Netlist, type NetPin, pinId, pinName,
} from "../../src/project-file/nets";
export {layoutProjectWires, type WireLayout} from "../../src/project-file/wire-crossings";
export {correctFootprint} from "../../src/project-file/footprint-fix";
export {type BoardProblem, checkBoard, type CheckLevel, problemPlaces} from "../../src/project-file/board-checks";
export {descriptionHtml, type FindMention, MAX_DESCRIPTION_LENGTH, readDescription} from "../../src/project-file/description";
export {
  decodeEmbeddedProject, makeHostedShareFragment, makeShareFragment, makeStoredShareFragment, MAX_SHARED_PROJECT_BYTES,
  readingPageUrl, readShareFragment, STORED_ID, STORED_PROJECTS_URL,
} from "../../src/project-file/share-link";

// The board renderer, for pictures of a board.
export {boardOverhang, fabricationFiles, NO_OVERHANG, renderBoardSvg} from "../../src/board-render";
export {zipped} from "../../src/project-file/zip";

// The parts catalog, as the editor's Components panel lists it.
export {COMPONENT_DEFINITIONS, type ComponentDefinition, getComponentDefinition} from "../../src/parts/component-definitions";
export {datasheetAddress, datasheetFor, type PartDatasheet} from "../../src/parts/datasheets";
export {SMD_PACKAGES, smdPadsFit} from "../../src/parts/smd-packages";
export {
  ADVANCED_COMPONENT_DEFINITIONS, type AdvancedComponentDefinition, type PartFront, type PartSide, type PinOffset,
} from "../../src/parts/advanced-component-definitions";
export {CATALOG_ICS, type IcDefinition} from "../../src/parts/ic-definitions";
export {
  catalogDefinitionFor, plannedCatalogDefinitionFor, footprintCorrection, newFootprint, CUSTOM_PART_ID, customPartDefinition, customPartShape, type CustomPartSpec, MAX_CUSTOM_PART_SIDE, shapedPartSpec,
} from "../../src/parts/custom-parts";
export {advancedPinCount, icPins, turnedSide} from "../../src/parts/part-geometry";
export {keptPinNames, MAX_PIN_NAME_LENGTH, type PinNames} from "../../src/parts/pin-names";
export {CATALOG_CATEGORIES, type CategoryId, getCategoryPath} from "../../src/parts/catalog-categories";
export {ensureComponentIds} from "../../src/project-file/component-ids";
export {
  isInWorkspace, isOnBoard, MAX_OFF_BOARD_SPACE, offBoardRefs, offBoardSpace, resizedPlaces, straddlesEdge,
} from "../../src/project-file/off-board";
export {fittingText, isLead, wireFittings} from "../../src/project-file/wire-fittings";
export {pluggedParts} from "../../src/project-file/plugged-parts";
export {
  type CircuitRequirements, createRequirements, includeRequiredComponents, requiredPinKey, requirementPinName, turnedParts, validateRequirements,
} from "../../src/project-file/requirements";
// The autorouter, the same one the editor's Autoroute runs, and its settings.
export {autoroute, type AutorouteResult, type NetRouteReason, type NetRouteReport, withAdditions} from "../../src/project-file/autoroute/autoroute";
export {clearsCuts, connectionsLost, withoutWiring} from "../../src/project-file/autoroute/from-scratch";
// The auto-placer, the same one the editor's Auto-place runs, and its settings.
export {autoplace, type AutoplaceResult, type UnplacedReason, withPlacement} from "../../src/project-file/autoplace/autoplace";
export {forWholeLayout} from "../../src/project-file/autoplace/from-scratch";
export {
  type AutoplaceOptions, DEFAULT_AUTOPLACE_OPTIONS, PLACE_EFFORTS, PLACE_SPACINGS, type PlaceEffort, readAutoplaceOptions,
} from "../../src/project-file/autoplace/options";
export {
  type AutorouteOptions, DEFAULT_AUTOROUTE_OPTIONS, MAX_ROUTE_WIDTH, MIN_ROUTE_WIDTH, readAutorouteOptions, ROUTE_COLOR, ROUTE_COLORS,
  ROUTE_CROSSINGS, ROUTE_EFFORTS, ROUTE_LOOKS, ROUTE_WIRE_KINDS,
} from "../../src/project-file/autoroute/options";
export {buildSteps, describeBuildSteps} from "../../src/project-file/build-order";
export {type SavedBuildItem} from "../../src/project-file/project-file";
export {
  partsToPlace, placedIds, requiredNetReports, type RequiredComponent, type RequiredPart, type RequiredPin,
} from "../../src/project-file/requirements";
export {componentId} from "../../src/project-file/component-ids";
export {placedPartPlan, planForLayout, requiredPartName, requiredPartPins} from "../../src/project-file/part-plans";
// The schematic (format version 15): the circuit as it's drawn, optional, whose connections are the
// project's requirements while it has one. Laid out from a list of parts and nets, or from the
// board; read for what it connects and its problems; drawn as a picture.
export {
  labelKey, samePoint, type SchematicSymbol, type SavedSchematic, SCHEMATIC_GRID_PX, type SymbolVariant,
} from "../../src/project-file/schematic/schematic-file";
export {type SchematicNet, schematicConnections, schematicPinKey} from "../../src/project-file/schematic/schematic-nets";
export {
  addLayoutNet, labelKindFor, layoutSchematic, relayoutSchematic, type LayoutNet, type LayoutOptions, type LayoutPart,
} from "../../src/project-file/schematic/schematic-layout";
export {boardProgress, circuitFromBoard} from "../../src/project-file/circuit";
export {boardLayoutParts, schematicFromBoard, schematicFromRequirements} from "../../src/project-file/schematic/schematic-sources";
export {updateSymbols, withBoardParts} from "../../src/project-file/schematic/schematic-edit";
export {sameConnections} from "../../src/project-file/schematic/schematic-requirements";
export {schematicChecks} from "../../src/project-file/schematic/schematic-checks";
export {requirementsFollowSchematic, schematicInStep, withSchematic} from "../../src/project-file/schematic/schematic-project";
export {symbolShape, symbolPins, labelDirection, labelRotationFor} from "../../src/project-file/schematic/schematic-symbols";
export {renderSchematicSvg, schematicBounds} from "../../src/board-render";
// The breadboard (format version 16): the circuit built a second way, on a solderless breadboard
// beside the board, its holes joined in strips of five and along its rails; handed to everything
// that reads a board as a project file of its own (layoutProject()).
export {
  BREADBOARD_SIZES, MAX_BREADBOARDS, MAX_BREADBOARD_GAP, anyStacked, boardsIn, breadboardBlocks, breadboardAt, breadboardColumnLabel, breadboardCount, breadboardSpan, breadboardSummary, readArrangement, breadboardHole, breadboardHoleName, breadboardPlaceNamed, breadboardRowLabel, breadboardShape, breadboardStripAt, bridgeGap, type BreadboardSize, isBreadboardSize,
  type NamedPlace, railColumnsText, railName,
} from "../../src/project-file/breadboard";
export {onOwnStrips} from "../../src/project-file/breadboard-landing";
export {resizedBreadboard} from "../../src/project-file/breadboard-size";
export {breadboardsToTry, couldGoAcross, freeOnOneBoard, headerPitch, inches, partsAcross, suitedGap, widthAcross} from "../../src/project-file/breadboard-modules";
export {
  breadboardProject, circuitSources, emptyBreadboard, emptyPcb, hasLayout, hasLayoutItems, initialLayout, LAYOUT_KINDS, type LayoutKind, layoutEntries, layoutNameFor,
  layoutProject, layoutsOf, projectParts, withLayout, withTwinsInStep,
} from "../../src/project-file/layouts";
export {hasHole} from "../../src/project-file/board-holes";
// What a board is: the one place a board's `type` is compared with "breadboard" or "pcb" (ESLint holds the editor to it).
export {
  isBreadboardBoard, isBreadboardType, isDrilledBoard, isDrilledType, isPcbBoard, isPcbType, isSolderedBoard, isSolderedType,
} from "../../src/project-file/board-kinds";
export {placedEntries, type PlacedEntry} from "../../src/project-file/part-plans";

// The circuit simulator (src/simulation/): it runs the circuit, tests it, works its controls, compares
// the board with the schematic and says what came of it, as data; simulation-words.ts words it.
export {
  type Behaviour, type CheckResult, columns, compareSources, type Comparison, type Corner, type Done, type Effect, freeInputs, isAlike,
  isWiredAlike, listed, measure, type NetReading, type PinPlace, PlanError, type PlotTrace, QUANTITIES, type Quantity, quantity, type Reading, runSweep,
  runTest, type RunNotice, settingsFor, type SimulationCircuit, simulationSources, type SimulationSource, type SupplyReading, type SweepPlan,
  type SweepReport, type TestPlan, type TestReport, type TestRun, type TestStage, type Trial, type TrialSettings, tryControls,
  type WiringDifference,
} from "../../src/simulation";

// Build posts (src/build-posts/): the rules the editor and the site share, and what a post's page says of
// its board.
export * from "../../src/project-file/build-post";
export * from "../../src/build-page/board-details";
export {changesBetween} from "../../src/build-page/comparison";
export {pageFrame} from "../../src/build-page/frame";
export {postArticle} from "../../src/build-page/article";
export * from "../../src/build-page/cards";
export * from "../../src/build-page/html";
export * from "../../src/build-page/icons";
export * from "../../src/build-page/written";
export * from "../../src/project-file/build-post-moderation";
export {partMentions} from "../../src/project-file/part-mentions";
export {billOfMaterials, groupPartList, partList} from "../../src/project-file/part-list";
export {wireColorText, wireList, wireListNote, wireListSum, wireTotalLength} from "../../src/project-file/wire-list";
export {supplyRails} from "../../src/project-file/rails";
export {boardSizeMm} from "../../src/project-file/board-size";
export {boardSizePx, type BoardView, makerMark, partIcons, solderJoints} from "../../src/board-render";
export {editPanels, panelProblem} from "../../src/project-file/edit-panels";
export {panelAt, panelCuts, stripsAt, withPanelCuts} from "../../src/project-file/panels";
export {holeName, panelPlaceNamed} from "../../src/project-file/hole-names";

/**
 * Motion's full feature set (adds layout and shared-layout animations to
 * domAnimation). Imported lazily by MotionLayoutProvider only, so it lands in
 * its own chunk and loads only where a layout animation is used.
 */
import { domMax } from "motion/react"

export default domMax

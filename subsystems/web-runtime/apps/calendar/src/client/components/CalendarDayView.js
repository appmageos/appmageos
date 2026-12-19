import { CalendarWeekView } from "./CalendarWeekView.js";

export class CalendarDayView extends CalendarWeekView {
  constructor(store, callbacks = {}) {
    super(store, callbacks, true);
  }
}

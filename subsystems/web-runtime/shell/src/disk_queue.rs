//! Disk work off the main thread, in the order it was asked for. On a slow USB stick one `fsync`, or
//! even a look at a folder, can take seconds; on the main thread every window stands still meanwhile.
use std::cell::OnceCell;
use std::future::Future;
use std::sync::{mpsc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

type Work = Box<dyn FnOnce() + Send>;

/// Saves of all queues that have not ended yet, for `finish_saves`.
static OPEN: Mutex<usize> = Mutex::new(0);
static ENDED: Condvar = Condvar::new();

fn open() -> MutexGuard<'static, usize> {
    OPEN.lock().unwrap_or_else(|error| error.into_inner())
}

struct Save;

impl Save {
    fn new() -> Self {
        *open() += 1;
        Self
    }
}

impl Drop for Save {
    fn drop(&mut self) {
        *open() -= 1;
        ENDED.notify_all();
    }
}

/// One thread, started with the first work. It ends with the queue, after the work already in it.
pub struct DiskQueue {
    name: &'static str,
    sender: OnceCell<mpsc::Sender<Work>>,
}

impl DiskQueue {
    pub const fn new(name: &'static str) -> Self {
        Self { name, sender: OnceCell::new() }
    }

    /// Queues `work` at once; the future only waits for its result and may be dropped.
    pub fn run<T: Send + 'static, F: FnOnce() -> T + Send + 'static>(&self, work: F) -> impl Future<Output = T> + use<T, F> {
        self.queue(false, work)
    }

    /// `saves`: the person would miss the result, so `finish_saves` waits for it.
    pub fn queue<T: Send + 'static, F: FnOnce() -> T + Send + 'static>(&self, saves: bool, work: F) -> impl Future<Output = T> + use<T, F> {
        let (done, result) = tokio::sync::oneshot::channel();
        let save = saves.then(Save::new);
        let work: Work = Box::new(move || {
            let value = work();
            drop(save);
            let _ = done.send(value);
        });
        // Without its thread the work is still done, here.
        if let Err(mpsc::SendError(work)) = self.sender.get_or_init(|| start(self.name)).send(work) {
            work();
        }
        async move { result.await.expect("queued disk work always ends") }
    }
}

fn start(name: &str) -> mpsc::Sender<Work> {
    let (sender, work) = mpsc::channel::<Work>();
    if let Err(error) = std::thread::Builder::new().name(name.to_string()).spawn(move || work.iter().for_each(|work| work())) {
        eprintln!("[disk] No thread for {name}: {error}");
    }
    sender
}

/// For a program that ends by itself after its last window closed: lets a save end first. False after
/// `limit`. Nothing is on the screen then. Logout and shutdown never wait here: the shell does not
/// catch SIGTERM, so it ends at once, and a save cut off by that leaves the old file whole.
pub fn finish_saves(limit: Duration) -> bool {
    !ENDED.wait_timeout_while(open(), limit, |open| *open > 0).unwrap_or_else(|error| error.into_inner()).1.timed_out()
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use gtk4::glib;
    use std::cell::RefCell;
    use std::pin::Pin;
    use std::rc::Rc;

    pub const SLOW: Duration = Duration::from_millis(400);

    /// Runs `work` on a main loop of its own.
    pub fn on_main_loop<T: 'static>(work: impl FnOnce() -> Pin<Box<dyn Future<Output = T>>>) -> T {
        let context = glib::MainContext::new();
        context.with_thread_default(|| context.block_on(work())).unwrap()
    }

    /// A disk step that ends when the main thread says so. False: the main thread never got to it,
    /// because it was the one waiting. No clock is measured, so a busy computer changes nothing.
    pub fn slow_step() -> (mpsc::Sender<()>, impl FnOnce() -> bool + Send) {
        let (go_on, wait) = mpsc::channel();
        (go_on, move || wait.recv_timeout(Duration::from_secs(20)).is_ok())
    }

    #[test]
    fn slow_work_keeps_its_order_and_leaves_the_main_thread_free() {
        let (free, order) = on_main_loop(|| Box::pin(async {
            let (queue, order) = (DiskQueue::new("test"), Rc::new(RefCell::new(Vec::new())));
            let (go_on, step) = slow_step();
            let note = |number, step: Pin<Box<dyn Future<Output = bool>>>| {
                let log = order.clone();
                glib::spawn_future_local(async move { let free = step.await; log.borrow_mut().push(number); free })
            };
            let steps = [note(0, Box::pin(queue.run(step))), note(1, Box::pin(queue.run(|| true)))];
            glib::timeout_future(Duration::from_millis(20)).await;
            assert!(order.borrow().is_empty(), "nothing overtakes the slow step");
            let _ = go_on.send(());
            let mut free = true;
            for step in steps {
                free &= step.await.unwrap();
            }
            (free, order.take())
        }));
        assert!(free, "the main thread stood still");
        assert_eq!(order, [0, 1]);
    }

    #[test]
    fn the_program_waits_for_a_save_before_it_ends_but_not_for_a_read() {
        let read = DiskQueue::new("test");
        let (go_on, step) = slow_step();
        drop(read.run(step));
        assert!(finish_saves(Duration::from_secs(10)), "a read that hangs holds nothing up");
        let _ = go_on.send(());

        let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (queue, mark) = (DiskQueue::new("test"), done.clone());
        drop(queue.queue(true, move || { std::thread::sleep(SLOW); mark.store(true, std::sync::atomic::Ordering::SeqCst); }));
        drop(queue);
        assert!(!finish_saves(Duration::from_millis(10)), "the wait has an end");
        assert!(finish_saves(Duration::from_secs(20)));
        assert!(done.load(std::sync::atomic::Ordering::SeqCst));
    }
}

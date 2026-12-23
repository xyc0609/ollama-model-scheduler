using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Threading;
using Microsoft.Win32;
using Tray = System.Windows.Forms;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace Residency {
    sealed partial class Manager : Window {
        const string Id = "org.ollama-residency.manager";
        readonly string home;
        readonly bool verifying;
        readonly StackPanel content = new StackPanel { Margin=new Thickness(26,18,26,30) };
        readonly ScrollViewer scroll = new ScrollViewer { VerticalScrollBarVisibility=ScrollBarVisibility.Auto };
        readonly StackPanel sidebar = new StackPanel { Margin=new Thickness(12,22,12,12) };
        readonly TextBlock banner = new TextBlock { TextWrapping=TextWrapping.Wrap, Margin=new Thickness(24,6,24,6) };
        readonly DispatcherTimer timer = new DispatcherTimer();
        readonly Tray.NotifyIcon tray = new Tray.NotifyIcon();
        readonly Brush accent = new SolidColorBrush(Color.FromRgb(32,103,208));
        Bridge bridge;
        EventWaitHandle exitRequest, showRequest;
        RegisteredWaitHandle closing, opening;
        Map status = new Map();
        int page, generation;
        bool english, dark, updating, acting, finishing, sampleActive, wake, modelPending;
        DateTime lastSample = DateTime.MinValue, retry = DateTime.MinValue;
        int failures;
        string L(string en, string zh) { return english ? en : zh; }
        static object Value(Map map, string key) { object val; return map != null && map.TryGetValue(key, out val) ? val : null; }
        static Map Obj(Map map, string key) { return Value(map, key) as Map ?? new Map(); }
        static string Str(Map map, string key) { return Convert.ToString(Value(map,key)); }
        static double Num(Map map, string key) { return Convert.ToDouble(Value(map,key), CultureInfo.InvariantCulture); }
        static bool Yes(Map map, string key) { return Value(map,key) is bool && (bool)map[key]; }
        static IEnumerable<object> Items(Map map, string key) {
            return (Value(map,key) as System.Collections.IEnumerable ?? new object[0]).Cast<object>();
        }
        static IEnumerable<Map> Rows(Map map, string key) { return Items(map,key).OfType<Map>(); }
        static string GB(object number) { return number == null ? "—" : (Convert.ToDouble(number)/1e9).ToString("0.0") + " GB"; }
        static string Percent(object value) { return value == null ? "—" : Convert.ToDouble(value).ToString("0.0") + "%"; }
        static string[] modes = {"eco","balanced","performance","adaptive"};
        static string[] kinds = {"llm","autocomplete","embedding","embedding-batch","reranker","auxiliary"};
        static string[] actions = {"release-support","completion-only","pause","resume"};
        string NameOf(string key) {
            switch (key) {
                case "eco": return L("Eco","节能");
                case "balanced": return L("Balanced","平衡");
                case "performance": return L("Performance","性能");
                case "adaptive": return L("Adaptive","智能");
                case "llm": return L("Main model","主模型");
                case "autocomplete": case "completion": return L("Code completion","代码补全");
                case "embedding": return L("Embedding","向量检索");
                case "reranker": return L("Reranking","重排序");
                case "embedding-batch": return L("Batch embedding","批量向量化");
                case "auxiliary": return L("Auxiliary","辅助模型");
                case "release-support": return L("Release nonessential","释放非必要模型");
                case "completion-only": return L("Keep completion only","仅保留常驻补全");
                case "pause": return L("Pause new tasks","暂停接收新任务");
                case "resume": return L("Resume","恢复调度");
                case "running": return L("Running","运行正常");
                case "paused": return L("Paused","已暂停");
                case "waiting": return L("Waiting","等待中");
                case "starting": case "preparing": return L("Starting","准备中");
                case "loading": return L("Loading","加载中");
                case "releasing": return L("Releasing","释放中");
                case "standby": return L("On demand","待命中");
                case "stopped": return L("Stopped","已停止");
                case "unavailable": return L("Unavailable","不可用");
                case "normal": return L("Normal","正常");
                case "warning": return L("Warning","警告");
                case "critical": return L("Critical","严重");
                case "resource-serial": return L("Serial · resource guard","串行 · 资源保护");
                case "manual-serial": return L("Serial · user setting","串行 · 用户设置");
                case "unsupported-backend": return L("Serial · unverified backend","串行 · 后端未经验证");
                case "backend-busy": return L("Serial · backend busy","串行 · 后端繁忙");
                case "observing-parallel": return L("Verifying concurrency","正在验证并发");
                case "parallel": return L("Parallel","并行");
                case "mixed": return L("CPU + GPU","CPU 与 GPU 混合");
                case "gpu": case "cpu": return key.ToUpperInvariant();
                case "manual": return L("Manual","手动启动");
                case "login": return L("At sign-in","登录启动");
                case "demand": return L("On demand","按需启动");
                case "ac": return L("Plugged in","外接电源");
                case "battery": return L("Battery","电池供电");
                case "finished": return L("Completed","任务完成");
                case "resident-ready": return L("Loaded","已加载");
                case "unloaded": return L("Released","已释放");
                case "error": return L("Error","错误");
                case "cancelled": return L("Cancelled","已取消");
                case "port-in-use": return L("Port occupied. Close the original Ollama tray app to hand over, or choose another port.",
                    "端口已占用。可从托盘退出原 Ollama 后重试接管，或在设置中更换端口。");
                case "restore-changed": return L("Original installation changed. Open Ollama manually.","原版安装已变化，请手动启动 Ollama。");
                case "restore-unconfirmed": return L("Could not confirm the original listener.","未能确认原始服务已恢复，请检查 Ollama。");
                case "ollama-missing": return L("Ollama was not found.","找不到 Ollama。");
                case "node-missing": return L("Install Node.js 22 or newer.","需要 Node.js 22 或更高版本。");
                case "backend-exited": case "backend-start-failed": return L("Ollama is reconnecting.","正在重新连接 Ollama。");
                case "not-running": return L("Start the service first.","请先启动服务。");
                case "busy": return L("Wait for active requests to finish.","请等待正在执行的任务完成。");
                case "": case "unknown": case null: return L("Unknown","未知");
                default: return key;
            }
        }
        Brush Surface { get { return dark ? new SolidColorBrush(Color.FromRgb(40,43,49)) : Brushes.White; } }
        TextBlock Label(string text, double size = 14, bool strong = false) {
            return new TextBlock { Text=text, Foreground=Foreground, FontSize=size,
                FontWeight=strong ? FontWeights.SemiBold : FontWeights.Normal,
                Margin=new Thickness(4,5,4,5), TextWrapping=TextWrapping.Wrap, VerticalAlignment=VerticalAlignment.Center };
        }
        WrapPanel Line(params UIElement[] nodes) {
            var row = new WrapPanel();
            foreach (var node in nodes) row.Children.Add(node);
            return row;
        }
        Button ButtonFor(string label, Action action, bool selected = false) {
            var button = new Button { Content=label, FontSize=14, BorderThickness=new Thickness(1),
                BorderBrush=selected ? accent : (dark ? Brushes.DimGray : Brushes.LightGray),
                Background=selected ? accent : Surface, Foreground=selected ? Brushes.White : Foreground,
                Padding=new Thickness(11,7,11,7), Margin=new Thickness(3), MinHeight=34 };
            button.Click += (sender,args) => action();
            return button;
        }
        StackPanel Card(string heading) {
            var group = new StackPanel();
            if (!String.IsNullOrEmpty(heading)) group.Children.Add(Label(heading,16,true));
            content.Children.Add(new Border {Background=Surface, CornerRadius=new CornerRadius(8), Padding=new Thickness(14),
                Margin=new Thickness(0,6,0,6), Child=group});
            return group;
        }
        void Theme() {
            Background = dark ? new SolidColorBrush(Color.FromRgb(26,28,33)) : new SolidColorBrush(Color.FromRgb(244,246,249));
            Foreground = dark ? Brushes.WhiteSmoke : new SolidColorBrush(Color.FromRgb(29,36,44));
            banner.Foreground = dark ? Brushes.Khaki : Brushes.DarkRed;
        }
        void Navigate(int target) {
            modelUpdates.Clear();
            page = target;
            generation++;
            sidebar.Children.Clear();
            sidebar.Children.Add(Label("Ollama", 22, true));
            sidebar.Children.Add(Label("Residency Scheduler", 13));
            sidebar.Children.Add(Label(Build.Version, 12));
            string[] names = { L("Home","首页"), L("Models","模型"), L("Settings","设置"), L("Activity","运行记录") };
            for (int i = 0; i < names.Length; i++) {
                int selected = i;
                var button = ButtonFor(names[i], () => Navigate(selected), page == i);
                button.HorizontalContentAlignment = HorizontalAlignment.Left;
                sidebar.Children.Add(button);
            }
            scroll.ScrollToTop();
            content.Children.Clear();
            content.Children.Add(Label(names[page],24,true));
            if (SystemParameters.ClientAreaAnimation)
                content.BeginAnimation(OpacityProperty,new DoubleAnimation(.7,1,TimeSpan.FromMilliseconds(160)));
            if (page == 0) HomePage();
            else if (page == 1) modelLoad=Models();
            else if (page == 2) Settings();
            else Activity();
        }
        void TrayMenu() {
            var menu = new Tray.ContextMenuStrip();
            menu.Items.Add(L("Open","打开"), null, (s,e) => Reveal());
            menu.Items.Add(L("Start","启动服务"), null, (s,e) => Run("start"));
            menu.Items.Add(L("Stop","停止服务"), null, (s,e) => Run("stop"));
            menu.Items.Add(new Tray.ToolStripSeparator());
            var select = new Tray.ToolStripMenuItem(L("Work mode","工作模式"));
            foreach (string item in modes) {
                string mode = item;
                select.DropDownItems.Add(NameOf(mode),null,(s,e) => Run("mode", new {mode}));
            }
            menu.Items.Add(select);
            foreach (string item in actions) {
                string action = item;
                menu.Items.Add(NameOf(action),null,(s,e) => Run("resources",new {action}));
            }
            menu.Items.Add(new Tray.ToolStripSeparator());
            menu.Items.Add(L("Exit after tasks finish","退出调度器"),null,(s,e) => Quit());
            if (tray.ContextMenuStrip != null) tray.ContextMenuStrip.Dispose();
            tray.ContextMenuStrip = menu;
        }
        void Reveal() { Show(); WindowState = WindowState.Normal; Activate(); RefreshNow(); }
        void Error(Exception error) {
            banner.Text = NameOf(error.Message);
            if (!IsVisible && !verifying) tray.ShowBalloonTip(4000,Paths.Title,banner.Text,Tray.ToolTipIcon.Warning);
        }
        async void Quit() {
            if (finishing || acting) return;
            acting = true;
            try {
                if (bridge != null && !bridge.Exited) await bridge.Call("quit");
                finishing = true;
                Close();
            } catch (Exception e) { acting = false; Error(e); }
        }
        async void Run(string action, object data = null) {
            if (acting || bridge == null || finishing) return;
            acting = true;
            modelPending = action == "model";
            banner.Text = modelPending ? L("Waiting for Ollama…","等待 Ollama 响应…") : L("Working…","正在处理…");
            try {
                await bridge.Call(action, data);
                if (action == "startup") UpdateLogin((await bridge.Call("status")));
                status = await bridge.Call("status");
                banner.Text = "";
                Navigate(page);
            } catch (Exception e) { Error(e); }
            finally { acting = modelPending = false; }
        }
        void UpdateLogin(Map snapshot) {
            if (verifying) return;
            using (var key = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run")) {
                string cmd = "\"" + Path.Combine(Paths.Program,"ResidencyManager.exe") + "\" --tray";
                bool automatic = Str(Obj(snapshot,"startup"),"mode") != "manual";
                if (automatic && Convert.ToString(key.GetValue(Id)) != cmd) key.SetValue(Id,cmd);
                if (!automatic && Convert.ToString(key.GetValue(Id)) == cmd) key.DeleteValue(Id,false);
            }
        }
        async void Handover(bool restore) {
            if (acting || bridge == null) return;
            if (!Confirm(restore ? L("Stop scheduling, switch to manual startup and restore the original local Ollama?",
                "停止调度并改为手动启动，然后恢复原来的本地 Ollama 服务？") :
                L("After confirming, exit the original Ollama from its tray when idle. The scheduler will wait up to 60 seconds. Keep this receipt for restoration?",
                  "确认后请在任务结束时从托盘退出原 Ollama。调度器将保留恢复记录，最多等待 60 秒。继续？"))) return;
            acting=true;
            try {
                if (restore) {
                    await bridge.Call("stop");
                    var prefs=Clone(Obj(status,"startup"));
                    prefs["mode"]="manual";
                    await bridge.Call("startup",prefs);
                    status=await bridge.Call("status");
                    UpdateLogin(status);
                    await Task.Run(()=>Original.Restore(home));
                    banner.Text=L("Original Ollama is listening on 11434.","已恢复原 Ollama，正在监听 11434。");
                } else {
                    await Task.Run(()=>Original.Record(home));
                    banner.Text=L("Waiting for the original Ollama to exit…","等待从托盘退出原 Ollama…");
                    for(int i=0;i<120 && Hardware.Listener(11434)!=0;i++) await Task.Delay(500);
                    if (Hardware.Listener(11434)!=0) throw new IOException("port-in-use");
                    await bridge.Call("start");
                    banner.Text="";
                }
                status=await bridge.Call("status");
                Navigate(page);
            } catch (Exception error) { Error(error); }
            finally { acting=false; }
        }
        async Task Observe() {
            if (sampleActive || bridge == null) return;
            sampleActive = true;
            bool resumed = wake;
            wake = false;
            try {
                var sample = await Task.Run(() => Hardware.Read(resumed));
                sample["wake"] = resumed;
                bridge.Sample(sample);
                lastSample = DateTime.UtcNow;
            } finally { sampleActive = false; }
        }
        async void RefreshNow() {
            if (updating || (acting && !modelPending) || finishing) return;
            updating = true;
            try {
                if (bridge == null || bridge.Exited) {
                    if (DateTime.UtcNow < retry) return;
                    if (bridge != null) bridge.Dispose();
                    bridge = null;
                    retry = DateTime.UtcNow.AddSeconds(Math.Min(60, Math.Pow(2,Math.Min(6,++failures))));
                    bridge = new Bridge(home);
                    await Observe();
                    await bridge.Call("boot");
                    if (Yes(status,"paused")) await bridge.Call("resources",new {action="pause"});
                    if (Yes(status, "listening") && Str(Obj(status,"startup"),"mode") == "manual")
                        await bridge.Call("start");
                }
                bool due = wake || (DateTime.UtcNow-lastSample).TotalSeconds >= (IsVisible ? 4 : 12);
                if (due) await Observe();
                if (!IsVisible && !due && status.Count > 0) return;
                bool first = status.Count==0;
                bool previous = Yes(status,"listening");
                status = await bridge.Call("status");
                failures = 0;
                if (page == 0 && IsVisible) HomePage();
                else if (first || (page == 1 && previous != Yes(status,"listening"))) Navigate(page);
                else if (page == 1 && IsVisible) foreach (var update in modelUpdates) update();
            } catch (Exception e) { Error(e); }
            finally { updating = false; }
        }
        void PowerChanged(object sender, PowerModeChangedEventArgs e) {
            if (e.Mode == PowerModes.Resume || e.Mode == PowerModes.StatusChange) {
                Dispatcher.BeginInvoke(new Action(() => { wake = true; RefreshNow(); }));
            }
        }
        Manager(bool test) {
            verifying = test;
            home = test ? Path.Combine(Path.GetTempPath(),"ors-check-" + Guid.NewGuid().ToString("N")) : Paths.Home;
            english = !CultureInfo.CurrentUICulture.Name.StartsWith("zh");
            dark = Convert.ToInt32(Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
                "AppsUseLightTheme",1)) == 0;
            if (!test && File.Exists(Path.Combine(home,"appearance.txt"))) {
                var value = File.ReadAllText(Path.Combine(home,"appearance.txt"));
                english = value.StartsWith("en");
                dark = value.EndsWith("dark");
            }
            Title = Paths.Title;
            Width = 960; Height = 740; MinWidth = 740; MinHeight = 510;
            WindowStartupLocation = WindowStartupLocation.CenterScreen;
            FontFamily = new FontFamily("Segoe UI, Microsoft YaHei UI");
            FontSize = 14;
            Theme();
            var layout = new DockPanel();
            sidebar.Width = 190;
            DockPanel.SetDock(sidebar,Dock.Left);
            layout.Children.Add(sidebar);
            DockPanel.SetDock(banner,Dock.Top);
            layout.Children.Add(banner);
            scroll.Content=content;
            layout.Children.Add(scroll);
            Content = layout;
            if (test) return;
            tray.Icon = System.Drawing.Icon.ExtractAssociatedIcon(Process.GetCurrentProcess().MainModule.FileName);
            tray.Text = Paths.Title;
            TrayMenu();
            tray.DoubleClick += (s,e) => Reveal();
            tray.Visible = true;
            SystemEvents.PowerModeChanged += PowerChanged;
            exitRequest = new EventWaitHandle(false, EventResetMode.AutoReset, "Local\\" + Id + ".quit");
            showRequest = new EventWaitHandle(false, EventResetMode.AutoReset, "Local\\" + Id + ".show");
            closing = ThreadPool.RegisterWaitForSingleObject(exitRequest,(s,t) => Dispatcher.BeginInvoke(new Action(Quit)),null,-1,false);
            opening = ThreadPool.RegisterWaitForSingleObject(showRequest,(s,t) => Dispatcher.BeginInvoke(new Action(Reveal)),null,-1,false);
            Closing += (s,e) => { if (!finishing) { e.Cancel=true; Hide(); } };
            Closed += (s,e) => {
                timer.Stop();
                SystemEvents.PowerModeChanged -= PowerChanged;
                closing.Unregister(null); opening.Unregister(null);
                showRequest.Dispose(); exitRequest.Dispose();
                tray.Dispose();
                if (bridge != null) bridge.Dispose();
                Application.Current.Shutdown();
            };
            timer.Interval = TimeSpan.FromSeconds(3);
            timer.Tick += (s,e) => RefreshNow();
            timer.Start();
            Navigate(0);
            RefreshNow();
        }

        async Task Verify(bool live) {
            try {
                using (bridge = new Bridge(home)) {
                    await Observe();
                    status = await bridge.Call("status");
                    if (Str(status,"state") != "stopped" || Num(Obj(status,"memory"),"total") <= 0)
                        throw new Exception("Invalid initial state");
                    await bridge.Call("mode",new {mode="adaptive"});
                    Map saved = await bridge.Call("export");
                    if (Str(Obj(saved,"settings"),"workMode") != "adaptive") throw new Exception("Settings did not persist");
                    await bridge.Call("import", new {json=Bridge.Json().Serialize(saved)});
                    await bridge.Call("restore");
                    if (live) {
                        if (String.IsNullOrEmpty(Environment.GetEnvironmentVariable("OLLAMA_MODELS")))
                            throw new InvalidOperationException("Specify a test model directory");
                        var probe = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback,0);
                        probe.Start();
                        int port = ((System.Net.IPEndPoint)probe.LocalEndpoint).Port;
                        probe.Stop();
                        await bridge.Call("startup",new {mode="manual",port,apps=new string[0]});
                        await bridge.Call("start");
                        await bridge.Call("model",new {model="bge-m3:latest",action="load"});
                        status = await bridge.Call("status");
                        if (!Yes(status,"residencyFresh") || !Rows(status,"residents").Any(r=>Str(r,"name")=="bge-m3:latest"))
                            throw new Exception("No verified embedding runner");
                    }
                    foreach (bool language in new [] {true,false})
                    foreach (bool night in new [] {true,false}) {
                        english = language; dark = night; Theme();
                        for (int i = 0; i < 4; i++) {
                            Navigate(i);
                            if (i==1) {
                                await modelLoad;
                                if (live && modelUpdates.Count==0) throw new Exception("Empty model list");
                            }
                            foreach (var size in new [] {new Size(740,510),new Size(1150,870)}) {
                                Measure(size);
                                Arrange(new Rect(size));
                                UpdateLayout();
                            }
                        }
                    }
                    await bridge.Call("quit");
                }
            } finally { if (Directory.Exists(home)) Directory.Delete(home,true); }
        }
        [STAThread] public static int Main(string[] args) {
            if (args.Length == 1 && args[0] == "--hardware") {
                var hardware = Hardware.Read(false);
                hardware.Remove("apps");
                using (var writer = new StreamWriter(Console.OpenStandardOutput(),new System.Text.UTF8Encoding(false)))
                    writer.WriteLine(Bridge.Json().Serialize(hardware));
                return 0;
            }
            if (args.Length == 2 && args[0] == "--owner") {
                Console.WriteLine(Hardware.Listener(Int32.Parse(args[1])));
                return 0;
            }
            bool test = args.Contains("--verify") || args.Contains("--verify-live");
            bool owner;
            using (var mutex = new Mutex(true,test ? null : "Local\\"+Id,out owner)) {
                if (!owner) {
                    EventWaitHandle show;
                    if (EventWaitHandle.TryOpenExisting("Local\\"+Id+".show",out show)) using (show) show.Set();
                    return 0;
                }
                var app = new Application { ShutdownMode=ShutdownMode.OnExplicitShutdown };
                var window = new Manager(test);
                if (test) {
                    app.Startup += async (s,e) => {
                        int code = 0;
                        try { await window.Verify(args.Contains("--verify-live")); }
                        catch (Exception error) { Console.Error.WriteLine(error); code = 1; }
                        app.Shutdown(code);
                    };
                } else if (!args.Contains("--tray")) window.Show();
                return app.Run();
            }
        }
    }
}

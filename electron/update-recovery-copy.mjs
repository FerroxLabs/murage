export const updateRecoveryCopy = Object.freeze({
  "BACKUP_UPGRADE_STAGED": "Murage is still installing the update. If this takes more than a few minutes, quit Murage, open Activity Monitor, select the process named ShipIt for Murage, and choose Force Quit. Then open Murage again. Your backup is kept.",
  "BACKUP_UPGRADE_REVIEW_REQUIRED": "This check stopped without changing anything, because the update may still be installing. Quit Murage and open it again. If this page comes back, open the diagnostics folder and contact support. Your backup is kept.",
  "landed-not-running": "The updated app is on disk, but this copy is still running the older version. Choose Return to workspace to try opening the updated app once more, or quit and open the updated copy. Your backup is kept.",
  "BACKUP_UPGRADE_CLEANUP_FAILED": "Murage could not finish closing its background work. Your backup is kept. Try again, or open the diagnostics folder for help.",
  "return-unconfirmed": "The update was set aside and your backup was kept. Choose Return to workspace to try opening your workspace again.",
  "BACKUP_UPGRADE_ACTION_UNAVAILABLE": "This update is paused. Choose Return to workspace or open diagnostics. Your backup is kept.",
  "return-revoked": "Try Quit again, then open Murage. Your backup is kept.",
  "installer-wait": "Murage is installing the update. Please wait. Your backup is kept.",
  "update-not-applied": "The update did not install, so Murage opened the version you already had. Your data is unchanged. Choose Return to workspace, then Settings, About & help, Check for updates to try the update again. If it stops here again, choose Open diagnostics folder. Code: UPDATE_NOT_APPLIED.",
    "quit": "Quit",
    "update-wait": "Please wait while Murage finishes this step. Your backup is kept.",
  "cleanup-stopped": "Your backup is kept. Murage needs another try to close some background work.",
  "settled-stopped": "The update was set aside and your backup was kept.",
  "set-aside-foreign": "This is my computer, continue",
  "set-aside-foreign-note": "If Murage is used only on this computer, and this folder isn't shared with or synced from another computer, choose This is my computer, continue. Murage renames the old lock files beside the folder (it doesn't delete them) and opens again. Your data isn't changed.",
  "LEASE_TAKEOVER_REFUSED": "Murage couldn't confirm that nothing else is using this data folder, so it left the lock files as they are. Quit Murage on any other computer that uses this folder, restart this computer, then try again.",
  "lease-busy": "Another copy of Murage may still be open. Quit every other Murage window, then choose Retry startup.",
  "lease-invalid": "Murage can't read the lock on its data folder, so it can't tell whether another copy of Murage is using your data, and it won't start. Your data is kept as it is. Retrying or restoring a backup won't change this. The details are in {log file}."
});
const translations = {
  "de": {
    "BACKUP_UPGRADE_STAGED": "Murage installiert das Update noch. Wenn das länger als ein paar Minuten dauert, beende Murage, öffne die Aktivitätsanzeige, wähle den Prozess ShipIt für Murage und dann Sofort beenden. Öffne Murage danach erneut. Dein Backup bleibt erhalten.",
    "BACKUP_UPGRADE_REVIEW_REQUIRED": "Diese Prüfung hat angehalten, ohne etwas zu ändern, weil das Update möglicherweise noch installiert wird. Beende Murage und öffne es erneut. Wenn diese Seite wieder erscheint, öffne den Diagnoseordner und kontaktiere den Support. Dein Backup bleibt erhalten.",
    "landed-not-running": "Die aktualisierte App liegt auf der Festplatte, aber diese Kopie verwendet noch die ältere Version. Wähle Zurück zum Arbeitsbereich, um die aktualisierte App noch einmal zu öffnen, oder beende Murage und öffne die aktualisierte Kopie. Dein Backup bleibt erhalten.",
    "BACKUP_UPGRADE_CLEANUP_FAILED": "Murage konnte seine Hintergrundarbeit nicht vollständig beenden. Dein Backup bleibt erhalten. Versuche es erneut oder öffne den Diagnoseordner, um Hilfe zu erhalten.",
    "return-unconfirmed": "Das Update wurde beiseitegelegt und dein Backup bleibt erhalten. Wähle Zurück zum Arbeitsbereich, um deinen Arbeitsbereich erneut zu öffnen.",
    "BACKUP_UPGRADE_ACTION_UNAVAILABLE": "Dieses Update ist pausiert. Wähle Zurück zum Arbeitsbereich oder öffne die Diagnose. Dein Backup bleibt erhalten.",
    "return-revoked": "Versuche erneut, Murage zu beenden, und öffne es danach wieder. Dein Backup bleibt erhalten.",
    "installer-wait": "Murage installiert das Update. Bitte warte. Dein Backup bleibt erhalten.",
    "update-not-applied": "Das Update wurde nicht installiert, daher hat Murage die Version geöffnet, die du schon hattest. Deine Daten sind unverändert. Wähle „Return to workspace“, dann Einstellungen, Info & Hilfe, Nach Updates suchen, um das Update erneut zu versuchen. Wenn es hier wieder anhält, wähle „Open diagnostics folder“. Code: UPDATE_NOT_APPLIED.",
    "quit": "Beenden",
    "update-wait": "Bitte warte, während Murage diesen Schritt abschließt. Dein Backup bleibt erhalten.",
    "cleanup-stopped": "Dein Backup bleibt erhalten. Murage braucht einen weiteren Versuch, um einige Hintergrundaufgaben zu schließen.",
    "settled-stopped": "Das Update wurde beiseitegelegt und dein Backup bleibt erhalten.",
    "set-aside-foreign": "Das ist mein Computer, weiter",
    "set-aside-foreign-note": "Wenn Murage nur auf diesem Computer verwendet wird und dieser Ordner nicht mit einem anderen Computer geteilt oder von dort synchronisiert wird, wähle Das ist mein Computer, weiter. Murage benennt die alten Sperrdateien neben dem Ordner um (es löscht sie nicht) und öffnet sich erneut. Deine Daten bleiben unverändert.",
    "LEASE_TAKEOVER_REFUSED": "Murage konnte nicht bestätigen, dass nichts anderes diesen Datenordner verwendet, und hat die Sperrdateien deshalb unverändert gelassen. Beende Murage auf jedem anderen Computer, der diesen Ordner verwendet, starte diesen Computer neu und versuche es dann erneut.",
    "lease-busy": "Möglicherweise ist noch eine andere Kopie von Murage geöffnet. Schließe alle anderen Murage-Fenster und wähle dann Start erneut versuchen.",
    "lease-invalid": "Murage kann die Sperre seines Datenordners nicht lesen und kann daher nicht erkennen, ob eine andere Kopie von Murage deine Daten verwendet, deshalb startet es nicht. Deine Daten bleiben unverändert. Erneut versuchen oder ein Backup wiederherstellen ändert daran nichts. Die Details stehen in {log file}."
  },
  "es": {
    "BACKUP_UPGRADE_STAGED": "Murage sigue instalando la actualización. Si tarda más de unos minutos, cierra Murage, abre Monitor de Actividad, selecciona el proceso ShipIt de Murage y elige Forzar salida. Luego vuelve a abrir Murage. Tu copia de seguridad se conserva.",
    "BACKUP_UPGRADE_REVIEW_REQUIRED": "Esta comprobación se detuvo sin cambiar nada, porque es posible que la actualización aún se esté instalando. Cierra Murage y vuelve a abrirlo. Si esta página vuelve a aparecer, abre la carpeta de diagnósticos y contacta con soporte. Tu copia de seguridad se conserva.",
    "landed-not-running": "La aplicación actualizada está en el disco, pero esta copia sigue ejecutando la versión anterior. Elige Volver al espacio de trabajo para intentar abrir la aplicación actualizada una vez más, o cierra y abre la copia actualizada. Tu copia de seguridad se conserva.",
    "BACKUP_UPGRADE_CLEANUP_FAILED": "Murage no pudo terminar de cerrar su trabajo en segundo plano. Tu copia de seguridad se conserva. Inténtalo de nuevo o abre la carpeta de diagnósticos para obtener ayuda.",
    "return-unconfirmed": "La actualización se dejó de lado y tu copia de seguridad se conservó. Elige Volver al espacio de trabajo para intentar abrirlo de nuevo.",
    "BACKUP_UPGRADE_ACTION_UNAVAILABLE": "Esta actualización está en pausa. Elige Volver al espacio de trabajo o abre los diagnósticos. Tu copia de seguridad se conserva.",
    "return-revoked": "Intenta salir de nuevo y luego abre Murage. Tu copia de seguridad se conserva.",
    "installer-wait": "Murage está instalando la actualización. Espera un momento. Tu copia de seguridad se conserva.",
    "update-not-applied": "La actualización no se instaló, así que Murage abrió la versión que ya tenías. Tus datos no han cambiado. Elige “Return to workspace” y luego Ajustes, Acerca de y ayuda, Buscar actualizaciones para intentar la actualización de nuevo. Si vuelve a detenerse aquí, elige “Open diagnostics folder”. Código: UPDATE_NOT_APPLIED.",
    "quit": "Salir",
    "update-wait": "Espera mientras Murage termina este paso. Tu copia de seguridad se conserva.",
    "cleanup-stopped": "Tu copia de seguridad se conserva. Murage necesita otro intento para cerrar algunas tareas en segundo plano.",
    "settled-stopped": "La actualización se dejó de lado y tu copia de seguridad se conservó.",
    "set-aside-foreign": "Este es mi ordenador, continuar",
    "set-aside-foreign-note": "Si Murage solo se usa en este ordenador y esta carpeta no se comparte ni se sincroniza con otro ordenador, elige Este es mi ordenador, continuar. Murage cambia el nombre de los archivos de bloqueo antiguos junto a la carpeta (no los elimina) y vuelve a abrirse. Tus datos no cambian.",
    "LEASE_TAKEOVER_REFUSED": "Murage no pudo confirmar que nada más esté usando esta carpeta de datos, así que dejó los archivos de bloqueo como estaban. Cierra Murage en cualquier otro ordenador que use esta carpeta, reinicia este ordenador y vuelve a intentarlo.",
    "lease-busy": "Puede que otra copia de Murage siga abierta. Cierra todas las demás ventanas de Murage y elige Reintentar inicio.",
    "lease-invalid": "Murage no puede leer el bloqueo de su carpeta de datos, así que no puede saber si otra copia de Murage está usando tus datos, y no se iniciará. Tus datos se conservan tal como están. Reintentar o restaurar una copia de seguridad no cambiará esto. Los detalles están en {log file}."
  },
  "fr": {
    "BACKUP_UPGRADE_STAGED": "Murage installe encore la mise à jour. Si cela prend plus de quelques minutes, quitte Murage, ouvre Moniteur d’activité, sélectionne le processus ShipIt de Murage et choisis Forcer à quitter. Rouvre ensuite Murage. Ta sauvegarde est conservée.",
    "BACKUP_UPGRADE_REVIEW_REQUIRED": "Cette vérification s’est arrêtée sans rien modifier, car la mise à jour est peut-être encore en cours d’installation. Quitte Murage et rouvre-le. Si cette page revient, ouvre le dossier de diagnostics et contacte l’assistance. Ta sauvegarde est conservée.",
    "landed-not-running": "L’application mise à jour est sur le disque, mais cette copie utilise encore l’ancienne version. Choisis Retour à l’espace de travail pour essayer d’ouvrir encore une fois l’application mise à jour, ou quitte et ouvre la copie mise à jour. Ta sauvegarde est conservée.",
    "BACKUP_UPGRADE_CLEANUP_FAILED": "Murage n’a pas pu terminer l’arrêt de ses tâches en arrière-plan. Ta sauvegarde est conservée. Réessaie ou ouvre le dossier de diagnostics pour obtenir de l’aide.",
    "return-unconfirmed": "La mise à jour a été mise de côté et ta sauvegarde est conservée. Choisis Retour à l’espace de travail pour essayer de le rouvrir.",
    "BACKUP_UPGRADE_ACTION_UNAVAILABLE": "Cette mise à jour est en pause. Choisis Retour à l’espace de travail ou ouvre les diagnostics. Ta sauvegarde est conservée.",
    "return-revoked": "Essaie de quitter à nouveau, puis ouvre Murage. Ta sauvegarde est conservée.",
    "installer-wait": "Murage installe la mise à jour. Patiente un instant. Ta sauvegarde est conservée.",
    "update-not-applied": "La mise à jour ne s’est pas installée, donc Murage a ouvert la version que tu avais déjà. Tes données sont inchangées. Choisis « Return to workspace », puis Réglages, À propos et aide, Rechercher des mises à jour pour réessayer la mise à jour. Si elle s’arrête encore ici, choisis « Open diagnostics folder ». Code : UPDATE_NOT_APPLIED.",
    "quit": "Quitter",
    "update-wait": "Patiente pendant que Murage termine cette étape. Ta sauvegarde est conservée.",
    "cleanup-stopped": "Ta sauvegarde est conservée. Murage a besoin d’un nouvel essai pour fermer certaines tâches en arrière-plan.",
    "settled-stopped": "La mise à jour a été mise de côté et ta sauvegarde est conservée.",
    "set-aside-foreign": "C’est mon ordinateur, continuer",
    "set-aside-foreign-note": "Si Murage n’est utilisé que sur cet ordinateur et que ce dossier n’est ni partagé avec un autre ordinateur ni synchronisé depuis un autre, choisis C’est mon ordinateur, continuer. Murage renomme les anciens fichiers de verrou à côté du dossier (il ne les supprime pas) et se rouvre. Tes données ne changent pas.",
    "LEASE_TAKEOVER_REFUSED": "Murage n’a pas pu confirmer que rien d’autre n’utilise ce dossier de données, il a donc laissé les fichiers de verrou tels quels. Quitte Murage sur tout autre ordinateur qui utilise ce dossier, redémarre cet ordinateur, puis réessaie.",
    "lease-busy": "Une autre copie de Murage est peut-être encore ouverte. Ferme toutes les autres fenêtres de Murage, puis choisis Réessayer le démarrage.",
    "lease-invalid": "Murage ne peut pas lire le verrou de son dossier de données, il ne peut donc pas savoir si une autre copie de Murage utilise tes données, et il ne démarrera pas. Tes données sont conservées telles quelles. Réessayer ou restaurer une sauvegarde n’y changera rien. Les détails se trouvent dans {log file}."
  },
  "pt-br": {
    "BACKUP_UPGRADE_STAGED": "O Murage ainda está instalando a atualização. Se isso levar mais de alguns minutos, encerre o Murage, abra o Monitor de Atividade, selecione o processo ShipIt do Murage e escolha Forçar Encerrar. Depois abra o Murage novamente. Seu backup será mantido.",
    "BACKUP_UPGRADE_REVIEW_REQUIRED": "Esta verificação parou sem alterar nada, porque a atualização ainda pode estar sendo instalada. Encerre o Murage e abra novamente. Se esta página voltar, abra a pasta de diagnósticos e entre em contato com o suporte. Seu backup será mantido.",
    "landed-not-running": "O aplicativo atualizado está no disco, mas esta cópia ainda está executando a versão anterior. Escolha Voltar ao espaço de trabalho para tentar abrir o aplicativo atualizado mais uma vez, ou encerre e abra a cópia atualizada. Seu backup será mantido.",
    "BACKUP_UPGRADE_CLEANUP_FAILED": "O Murage não conseguiu terminar de encerrar o trabalho em segundo plano. Seu backup será mantido. Tente novamente ou abra a pasta de diagnósticos para obter ajuda.",
    "return-unconfirmed": "A atualização foi deixada de lado e seu backup foi mantido. Escolha Voltar ao espaço de trabalho para tentar abri-lo novamente.",
    "BACKUP_UPGRADE_ACTION_UNAVAILABLE": "Esta atualização está pausada. Escolha Voltar ao espaço de trabalho ou abra os diagnósticos. Seu backup será mantido.",
    "return-revoked": "Tente encerrar novamente e depois abra o Murage. Seu backup será mantido.",
    "installer-wait": "O Murage está instalando a atualização. Aguarde. Seu backup será mantido.",
    "update-not-applied": "A atualização não foi instalada, então o Murage abriu a versão que você já tinha. Seus dados não foram alterados. Escolha “Return to workspace” e depois Configurações, Sobre e ajuda, Verificar atualizações para tentar a atualização de novo. Se parar aqui de novo, escolha “Open diagnostics folder”. Código: UPDATE_NOT_APPLIED.",
    "quit": "Sair",
    "update-wait": "Aguarde enquanto o Murage conclui esta etapa. Seu backup está preservado.",
    "cleanup-stopped": "Seu backup será mantido. O Murage precisa de mais uma tentativa para encerrar algumas tarefas em segundo plano.",
    "settled-stopped": "A atualização foi deixada de lado e seu backup foi mantido.",
    "set-aside-foreign": "Este é o meu computador, continuar",
    "set-aside-foreign-note": "Se o Murage é usado só neste computador e esta pasta não é compartilhada com outro computador nem sincronizada a partir dele, escolha Este é o meu computador, continuar. O Murage renomeia os arquivos de bloqueio antigos ao lado da pasta (não os apaga) e abre de novo. Seus dados não mudam.",
    "LEASE_TAKEOVER_REFUSED": "O Murage não conseguiu confirmar que nada mais está usando esta pasta de dados, então deixou os arquivos de bloqueio como estavam. Feche o Murage em qualquer outro computador que use esta pasta, reinicie este computador e tente de novo.",
    "lease-busy": "Outra cópia do Murage pode ainda estar aberta. Feche todas as outras janelas do Murage e escolha Tentar iniciar novamente.",
    "lease-invalid": "O Murage não consegue ler o bloqueio da sua pasta de dados, então não consegue saber se outra cópia do Murage está usando seus dados, e não vai iniciar. Seus dados são mantidos como estão. Tentar novamente ou restaurar um backup não vai mudar isso. Os detalhes estão em {log file}."
  },
  "ja": {
    "BACKUP_UPGRADE_STAGED": "Murage はまだアップデートをインストールしています。数分以上かかる場合は Murage を終了し、アクティビティモニタで Murage の ShipIt プロセスを選び、強制終了してください。その後 Murage をもう一度開いてください。バックアップは保持されます。",
    "BACKUP_UPGRADE_REVIEW_REQUIRED": "アップデートがまだインストール中の可能性があるため、この確認は何も変更せずに停止しました。Murage を終了してもう一度開いてください。このページが再び表示される場合は、診断フォルダを開いてサポートに連絡してください。バックアップは保持されます。",
    "landed-not-running": "更新済みのアプリはディスクにありますが、このコピーはまだ以前のバージョンを実行しています。「ワークスペースに戻る」を選んで更新済みアプリをもう一度開くか、終了して更新済みのコピーを開いてください。バックアップは保持されます。",
    "BACKUP_UPGRADE_CLEANUP_FAILED": "Murage はバックグラウンド処理の終了を完了できませんでした。バックアップは保持されます。もう一度試すか、診断フォルダを開いてサポートを受けてください。",
    "return-unconfirmed": "アップデートは見送られ、バックアップは保持されています。「ワークスペースに戻る」を選んでもう一度開いてください。",
    "BACKUP_UPGRADE_ACTION_UNAVAILABLE": "このアップデートは一時停止しています。「ワークスペースに戻る」を選ぶか、診断を開いてください。バックアップは保持されます。",
    "return-revoked": "もう一度終了を試してから Murage を開いてください。バックアップは保持されます。",
    "installer-wait": "Murage はアップデートをインストールしています。お待ちください。バックアップは保持されます。",
    "update-not-applied": "アップデートがインストールされなかったため、Murage は以前のバージョンを開きました。データは変更されていません。「Return to workspace」を選び、設定、概要とヘルプ、「アップデートを確認」からもう一度アップデートしてください。ここでまた止まる場合は「Open diagnostics folder」を選んでください。コード: UPDATE_NOT_APPLIED。",
    "quit": "終了",
    "update-wait": "Murage がこの手順を完了するまでお待ちください。バックアップは保持されています。",
    "cleanup-stopped": "バックアップは保持されます。一部のバックグラウンド処理を終了するには、Murage がもう一度試す必要があります。",
    "settled-stopped": "アップデートは見送られ、バックアップは保持されています。",
    "set-aside-foreign": "これは自分のコンピュータです。続行",
    "set-aside-foreign-note": "Murage をこのコンピュータだけで使っていて、このフォルダを他のコンピュータと共有・同期していない場合は、「これは自分のコンピュータです。続行」を選んでください。Murage はフォルダの横にある古いロックファイルの名前を変更し（削除はしません）、もう一度開きます。データは変更されません。",
    "LEASE_TAKEOVER_REFUSED": "このデータフォルダを他に使っているものがないことを Murage が確認できなかったため、ロックファイルはそのままにしました。このフォルダを使っている他のコンピュータで Murage を終了し、このコンピュータを再起動してから、もう一度お試しください。",
    "lease-busy": "Murage の別のコピーがまだ開いている可能性があります。他の Murage のウィンドウをすべて閉じてから、「起動を再試行」を選んでください。",
    "lease-invalid": "Murage はデータフォルダーのロックを読み取れないため、Murage の別のコピーがデータを使用しているかどうかを判断できず、起動しません。データはそのまま保持されます。再試行やバックアップの復元では解決しません。詳細は {log file} にあります。"
  },
  "zh": {
    "BACKUP_UPGRADE_STAGED": "Murage 仍在安装更新。如果超过几分钟，请退出 Murage，打开“活动监视器”，选择 Murage 的 ShipIt 进程，然后选择“强制退出”。之后重新打开 Murage。你的备份会保留。",
    "BACKUP_UPGRADE_REVIEW_REQUIRED": "更新可能仍在安装，因此本次检查已停止，未做任何更改。请退出 Murage 并重新打开。如果再次出现此页面，请打开诊断文件夹并联系支持。你的备份会保留。",
    "landed-not-running": "更新后的应用已在磁盘上，但此副本仍在运行旧版本。选择“返回工作区”以再次尝试打开更新后的应用，或退出并打开更新后的副本。你的备份会保留。",
    "BACKUP_UPGRADE_CLEANUP_FAILED": "Murage 无法完成后台任务的关闭。你的备份会保留。请重试，或打开诊断文件夹寻求帮助。",
    "return-unconfirmed": "更新已搁置，备份已保留。选择“返回工作区”以尝试重新打开工作区。",
    "BACKUP_UPGRADE_ACTION_UNAVAILABLE": "此更新已暂停。请选择“返回工作区”或打开诊断。你的备份会保留。",
    "return-revoked": "请再次尝试退出，然后打开 Murage。你的备份会保留。",
    "installer-wait": "Murage 正在安装更新。请稍候。你的备份会保留。",
    "update-not-applied": "更新没有安装，因此 Murage 打开了你原来的版本。你的数据没有改变。请选择“Return to workspace”，然后在设置、关于与帮助中选择“检查更新”再次尝试更新。如果再次停在这里，请选择“Open diagnostics folder”。代码：UPDATE_NOT_APPLIED。",
    "quit": "退出",
    "update-wait": "请等待 Murage 完成此步骤。你的备份会保留。",
    "cleanup-stopped": "你的备份会保留。Murage 需要再试一次，才能关闭部分后台任务。",
    "settled-stopped": "更新已搁置，备份已保留。",
    "set-aside-foreign": "这是我的电脑，继续",
    "set-aside-foreign-note": "如果 Murage 只在这台电脑上使用，而且这个文件夹没有与其他电脑共享或从其他电脑同步，请选择“这是我的电脑，继续”。Murage 会给文件夹旁边的旧锁文件改名（不会删除它们），然后重新打开。你的数据不会改变。",
    "LEASE_TAKEOVER_REFUSED": "Murage 无法确认没有其他程序或电脑在使用这个数据文件夹，所以锁文件保持原样。请在使用这个文件夹的其他电脑上退出 Murage，重启这台电脑，然后再试一次。",
    "lease-busy": "可能还有另一个 Murage 副本处于打开状态。请关闭其他所有 Murage 窗口，然后选择“重试启动”。",
    "lease-invalid": "Murage 无法读取其数据文件夹上的锁，因此无法判断是否有另一个 Murage 副本正在使用你的数据，所以不会启动。你的数据保持原样。重试或恢复备份都无法改变这一点。详细信息在 {log file} 中。"
  },
  "hi": {
    "BACKUP_UPGRADE_STAGED": "Murage अभी अपडेट इंस्टॉल कर रहा है। अगर इसमें कुछ मिनट से ज़्यादा लगें, तो Murage बंद करें, Activity Monitor खोलें, Murage का ShipIt नाम का प्रोसेस चुनें और Force Quit चुनें। फिर Murage दोबारा खोलें। आपका बैकअप रखा गया है।",
    "BACKUP_UPGRADE_REVIEW_REQUIRED": "यह जाँच बिना कुछ बदले रुक गई, क्योंकि हो सकता है कि अपडेट अभी भी इंस्टॉल हो रहा हो। Murage बंद करके दोबारा खोलें। अगर यह पेज फिर आए, तो डायग्नोस्टिक्स फ़ोल्डर खोलें और सहायता से संपर्क करें। आपका बैकअप रखा गया है।",
    "landed-not-running": "अपडेट किया गया ऐप डिस्क पर है, लेकिन यह कॉपी अभी पुराना संस्करण चला रही है। अपडेट किया गया ऐप एक बार और खोलने के लिए कार्यक्षेत्र पर वापस जाएँ चुनें, या बंद करके अपडेट की गई कॉपी खोलें। आपका बैकअप रखा गया है।",
    "BACKUP_UPGRADE_CLEANUP_FAILED": "Murage अपना बैकग्राउंड काम पूरी तरह बंद नहीं कर सका। आपका बैकअप रखा गया है। फिर कोशिश करें, या मदद के लिए डायग्नोस्टिक्स फ़ोल्डर खोलें।",
    "return-unconfirmed": "अपडेट अलग रख दिया गया है और आपका बैकअप रखा गया है। कार्यक्षेत्र दोबारा खोलने के लिए कार्यक्षेत्र पर वापस जाएँ चुनें।",
    "BACKUP_UPGRADE_ACTION_UNAVAILABLE": "यह अपडेट रुका हुआ है। कार्यक्षेत्र पर वापस जाएँ चुनें या डायग्नोस्टिक्स खोलें। आपका बैकअप रखा गया है।",
    "return-revoked": "फिर से बंद करने की कोशिश करें, फिर Murage खोलें। आपका बैकअप रखा गया है।",
    "installer-wait": "Murage अपडेट इंस्टॉल कर रहा है। कृपया इंतज़ार करें। आपका बैकअप रखा गया है।",
    "update-not-applied": "अपडेट इंस्टॉल नहीं हुआ, इसलिए Murage ने वही संस्करण खोला जो आपके पास पहले से था। आपका डेटा नहीं बदला है। “Return to workspace” चुनें, फिर सेटिंग, परिचय और सहायता, अपडेट जाँचें से अपडेट दोबारा आज़माएँ। अगर यह फिर यहीं रुके, तो “Open diagnostics folder” चुनें। कोड: UPDATE_NOT_APPLIED.",
    "quit": "बंद करें",
    "update-wait": "कृपया Murage के इस चरण को पूरा करने तक इंतज़ार करें। आपका बैकअप रखा गया है।",
    "cleanup-stopped": "आपका बैकअप रखा गया है। कुछ बैकग्राउंड काम बंद करने के लिए Murage को एक और कोशिश करनी होगी।",
    "settled-stopped": "अपडेट अलग रख दिया गया है और आपका बैकअप रखा गया है।",
    "set-aside-foreign": "यह मेरा कंप्यूटर है, जारी रखें",
    "set-aside-foreign-note": "अगर Murage सिर्फ़ इसी कंप्यूटर पर इस्तेमाल होता है, और यह फ़ोल्डर किसी दूसरे कंप्यूटर के साथ शेयर या उससे सिंक नहीं होता, तो यह मेरा कंप्यूटर है, जारी रखें चुनें। Murage फ़ोल्डर के पास की पुरानी लॉक फ़ाइलों का नाम बदल देता है (उन्हें मिटाता नहीं) और फिर से खुलता है। आपका डेटा नहीं बदलता।",
    "LEASE_TAKEOVER_REFUSED": "Murage पक्का नहीं कर सका कि इस डेटा फ़ोल्डर को कोई और इस्तेमाल नहीं कर रहा, इसलिए उसने लॉक फ़ाइलें वैसी ही छोड़ दीं। इस फ़ोल्डर को इस्तेमाल करने वाले किसी भी दूसरे कंप्यूटर पर Murage बंद करें, इस कंप्यूटर को रीस्टार्ट करें, फिर दोबारा कोशिश करें।",
    "lease-busy": "Murage की कोई दूसरी कॉपी शायद अब भी खुली है। Murage की बाकी सभी विंडो बंद करें, फिर स्टार्टअप फिर से आज़माएँ चुनें।",
    "lease-invalid": "Murage अपने डेटा फ़ोल्डर का लॉक नहीं पढ़ पा रहा है, इसलिए यह नहीं बता सकता कि Murage की कोई दूसरी कॉपी आपका डेटा इस्तेमाल कर रही है या नहीं, और यह शुरू नहीं होगा। आपका डेटा जैसा है वैसा ही रखा गया है। फिर से कोशिश करने या बैकअप बहाल करने से यह नहीं बदलेगा। विवरण {log file} में हैं।"
  }
};
/** WIN-BACKUP-RT-1018: the whole-sentence backup codes the recovery window and the desktop notification show in the
 * person's language. A CHECKED MIRROR of src/locales/<locale>.json (the Electron main process does not load the
 * renderer packs): electron/backup-sentence-mirror.node-test.mjs fails unless every entry equals the locale key named in
 * shared/backup-capture-failure.mjs BACKUP_SENTENCE_KEYS byte for byte, so the two can never drift. */
export const backupSentenceMirror = Object.freeze({
  "en": Object.freeze({ "BACKUP_STARTED_AS_ADMINISTRATOR": "Murage is running as administrator, and backups only run when it is opened normally, so quit Murage and open it again without Run as administrator, then try again." }),
  "de": Object.freeze({ "BACKUP_STARTED_AS_ADMINISTRATOR": "Murage läuft als Administrator, und Backups laufen nur, wenn Murage normal geöffnet wird, also beende Murage, öffne es ohne „Als Administrator ausführen“ erneut und versuche es dann noch einmal." }),
  "es": Object.freeze({ "BACKUP_STARTED_AS_ADMINISTRATOR": "Murage se está ejecutando como administrador y las copias de seguridad solo funcionan cuando se abre de forma normal, así que cierra Murage, vuelve a abrirlo sin «Ejecutar como administrador» e inténtalo de nuevo." }),
  "fr": Object.freeze({ "BACKUP_STARTED_AS_ADMINISTRATOR": "Murage fonctionne en tant qu’administrateur, et les sauvegardes ne se lancent que lorsqu’il est ouvert normalement : quitte Murage, rouvre-le sans « Exécuter en tant qu’administrateur », puis réessaie." }),
  "pt-br": Object.freeze({ "BACKUP_STARTED_AS_ADMINISTRATOR": "O Murage está sendo executado como administrador, e os backups só funcionam quando ele é aberto normalmente, então feche o Murage, abra-o de novo sem “Executar como administrador” e tente novamente." }),
  "ja": Object.freeze({ "BACKUP_STARTED_AS_ADMINISTRATOR": "Murage は管理者として実行されています。バックアップは通常どおり開いたときだけ実行されるため、Murage を終了し、「管理者として実行」を使わずにもう一度開いてから、もう一度お試しください。" }),
  "zh": Object.freeze({ "BACKUP_STARTED_AS_ADMINISTRATOR": "Murage 正以管理员身份运行，而备份只在正常打开 Murage 时运行，所以请退出 Murage，不使用“以管理员身份运行”重新打开它，然后重试。" }),
  "hi": Object.freeze({ "BACKUP_STARTED_AS_ADMINISTRATOR": "Murage व्यवस्थापक के रूप में चल रहा है, और बैकअप तभी चलते हैं जब इसे सामान्य तरीके से खोला जाए, इसलिए Murage बंद करें, इसे “व्यवस्थापक के रूप में चलाएँ” के बिना फिर से खोलें, और फिर कोशिश करें।" }),
});
/** The shipped locale a tag resolves to here ("pt-BR" -> "pt-br", "de-AT" -> "de"), English otherwise. */
function recoveryLocale(locale) {
  const lang=String(locale ?? "en").toLowerCase().replace("_","-");
  return Object.hasOwn(backupSentenceMirror,lang) ? lang : Object.hasOwn(backupSentenceMirror,lang.split("-")[0]) ? lang.split("-")[0] : "en";
}
/** The mirrored whole-sentence backup sentences for a locale, by capture code. */
export function backupSentenceWords(locale="en") { return backupSentenceMirror[recoveryLocale(locale)]; }
export function updateRecoveryWords(locale="en") {
  const lang=String(locale ?? "en").toLowerCase().replace("_","-");
  return Object.freeze({ ...(translations[lang] ?? translations[lang.split("-")[0]] ?? updateRecoveryCopy), ...backupSentenceWords(locale) });
}

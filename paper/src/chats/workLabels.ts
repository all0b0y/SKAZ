import verbs from '../../../electron/bb/toolLabels.json'

export function ru() {
  return document.documentElement.lang.toLowerCase().startsWith('ru')
}

const translated = new Map<string,string>([
  ['No matches','Совпадений нет'],['No text in this range','В этом диапазоне нет текста'],
  ['Source unavailable','Источник недоступен'],['Access check unavailable','Не удалось проверить доступ'],
  ['Incomplete search','Поиск завершён частично'],['Search timed out','Время поиска истекло'],
  ['Library unavailable','Библиотека недоступна'],['Search result unavailable','Результат поиска недоступен'],
  ['Requested materials','Запрос списка материалов'],['Requested a source passage','Запрос фрагмента источника'],
  ['Requested material text','Запрос текста материала'],['Requested recent speech','Запрос недавних записей'],
  ['No transcript available','Нет доступной расшифровки'],
  ['Searching the web outside SKAZ','Ищу в интернете вне SKAZ'],['Searched the web outside SKAZ','Поиск в интернете вне SKAZ'],
  ['Reading a web page outside SKAZ','Читаю страницу вне SKAZ'],['Read a web page outside SKAZ','Чтение страницы вне SKAZ'],
  ['Running a command','Выполняю команду'],['Ran a command','Команда выполнена'],['Running a step','Выполняю действие'],
  ['Completed a step','Действие выполнено'],['Changing files','Изменяю файлы'],['Changed files','Файлы изменены'],
  ['Reading a file','Читаю файл'],['Read a file','Чтение файла'],['Searching','Ищу'],['Searched','Поиск'],
  ['Agent activity','Действие агента'],['Tool','Инструмент'],['Running tools','Выполняю действия'],['Ran tools','Выполнены действия'],
  ['Generating an image','Создаю изображение'],['Generated an image','Изображение готово'],
  ['Updating the plan','Обновляю план'],['Updating plan','Обновляю план'],['Updated the plan','План обновлён'],
  ['Selecting tools','Выбираю инструменты'],['Selected tools','Выбор инструментов'],['Thought','Обдумывание'],
  ['Checked available skills','Список доступных навыков'],['You changed the plan','Вы изменили план'],
  ['Contacted a connected app','Обращение к приложению выполнено'],
])
for(const {running,done,ruRunning,ruDone} of Object.values(verbs)) {
  translated.set(running,ruRunning)
  translated.set(done,ruDone)
}

export function toolCaption(label:string) {
  if (label === 'Tool · Tool') {return ru() ? 'Действие агента' : 'Agent activity'}
  if (!ru()) {return label}
  // Only translate canonical action text. Keep names as returned by the service.
  const suffix = label.indexOf(' · ')
  const title = suffix < 0 ? label : label.slice(0,suffix)
  return title.split(', ').map((word,index)=>{
    const count = / ×\d+$/u.exec(word)?.[0] ?? ''
    const verb = word.slice(0,word.length-count.length)
    const translation = translated.get(verb.charAt(0).toUpperCase()+verb.slice(1))
    if (!translation) {return word}
    return (index ? translation.charAt(0).toLowerCase()+translation.slice(1) : translation) + count
  }).join(', ') + (suffix < 0 ? '' : label.slice(suffix))
}

export function countMaterials(count:number) {
  if (!ru()) {return count + (count===1?' material':' materials')}
  const form=new Intl.PluralRules('ru').select(count)
  return count + (form==='one'?' материал':form==='few'?' материала':' материалов')
}

export function countSources(count:number) {
  if (!ru()) {return count + (count===1?' source':' sources')}
  const form=new Intl.PluralRules('ru').select(count)
  return count + (form==='one'?' источник':form==='few'?' источника':' источников')
}

const states = new Map<string,string>([
  ['Denied','Отклонено'],['Denied by you','Вы отклонили запрос'],['Cancelled','Отменено'],['Interrupted','Прервано'],['Stopped','Остановлено'],
  ['Result unknown','Результат неизвестен'],['Failed','Ошибка'],['Allowed','Разрешено'],['Allowed once','Разрешено один раз'],
  ['Allowed in this chat','Разрешено в этом чате'],['Answered','Получен ответ'],['Undone','Изменение отменено'],
  ['Automatic','Автоматически'],['Pending','Ожидается решение'],['Approved','Одобрено'],['Rejected','Отклонено'],
])
export function workTag(text?:string) {
  return ru() && text ? states.get(text) ?? text : text
}
